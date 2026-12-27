const twgl = require('twgl.js');

const BitmapSkin = require('./BitmapSkin');
const Drawable = require('./Drawable');
const PenSkin = require('./PenSkin');
const Rectangle = require('./Rectangle');
const ShaderManager = require('./ShaderManager');
const Silhouette = require('./Silhouette');
const SVGSkin = require('./SVGSkin');
const TextBubbleSkin = require('./TextBubbleSkin');

/**
 * @fileoverview
 * Quick versions of the slow functions in RenderWebGL for touching blocks. The answers are always the same, but these
 * remember things from one question to the next:
 * - The bounds of drawables that didn't change
 * - The colors of the pixels behind a drawable, for when it moves around in front of something that stays the same
 * - All colors that a drawable is touching, for scripts that ask for many of them at the same place
 *
 * To know whether something changed there are:
 * - RenderWebGL#changes, which goes up when something visible changes
 * - Drawable#stateVersion, which goes up when anything about that drawable changes
 * - Silhouette#version and Silhouette.changes, because drawing something in a larger size makes a better silhouette
 *
 * Skins from extensions could do anything, so these are left to the slow functions.
 */

/** How many colors colorCode() can tell apart */
const COLORS = 1 << 14;

/** How many questions to remember all colors for */
const MAX_ANSWERS = 8;

/** How many backgrounds to remember */
const MAX_BACKDROPS = 4;

/**
 * Skins that only change their silhouette in ways we know about.
 * @type {Map<Function, Function>}
 */
const KNOWN_SKINS = new Map([BitmapSkin, SVGSkin, PenSkin].map(i => [i, i.prototype.updateSilhouette]));

/**
 * @param {Skin} skin
 * @returns {boolean} true if the skin is one of ours, so everything touching blocks use is in its silhouette
 */
const isKnownSkin = skin => KNOWN_SKINS.get(skin.constructor) === skin.updateSilhouette;

// Values of Drawable#touchingKind
const KIND_IGNORED = 0;
const KIND_KNOWN = 1;
const KIND_UNKNOWN = 2;

const SHAPE_EFFECTS = Object.values(ShaderManager.EFFECT_INFO)
    .filter(i => i.shapeChanges)
    .reduce((mask, i) => mask | i.mask, 0);

/** Masked drawables ignore the ghost effect */
const MASKED_EFFECTS = ~ShaderManager.EFFECT_INFO.ghost.mask;

/** See getLocalPosition() in Drawable */
const FLOATING_POINT_ERROR_ALLOWANCE = 1e-6;

const __point = twgl.v3.create();
const __color = new Uint8ClampedArray(4);
const __rectangle = new Rectangle();

/**
 * Two colors have the same code if colorMatches() in RenderWebGL is true for them.
 * @param {ArrayLike<number>} color
 * @returns {number} 0 to COLORS - 1
 */
const colorCode = color => ((color[0] & 0b11111000) << 6) | ((color[1] & 0b11111000) << 1) | ((color[2] & 0b11110000) >> 4);

/**
 * Everything that Drawable#isTouching looks at, without having to go through many objects for each pixel.
 */
class Shape {
    constructor () {
        this.drawable = null;
        /** The other properties can be used instead of Drawable#isTouching. */
        this.isSimple = false;
        this.isNearest = false;
        this.data = new Uint8ClampedArray(0);
        this.width = 0;
        this.height = 0;
        this.m0 = 0.5;
        this.m1 = 0.5;
        this.m3 = 0.5;
        this.m4 = 0.5;
        this.m5 = 0.5;
        this.m7 = 0.5;
        this.m12 = 0.5;
        this.m13 = 0.5;
        this.m15 = 0.5;
    }

    /**
     * @param {Drawable} drawable updateCPURenderAttributes() was called for it.
     */
    load (drawable) {
        const silhouette = drawable.skin._silhouette;
        this.drawable = drawable;
        this.isNearest = drawable.isTouching === drawable._isTouchingNearest;
        this.isSimple = (drawable.enabledEffects & SHAPE_EFFECTS) === 0 && silhouette._colorData !== null;
        if (!this.isSimple) return;
        this.data = silhouette._colorData;
        this.width = silhouette._width;
        this.height = silhouette._height;
        const m = drawable._inverseMatrix;
        this.m0 = m[0];
        this.m1 = m[1];
        this.m3 = m[3];
        this.m4 = m[4];
        this.m5 = m[5];
        this.m7 = m[7];
        this.m12 = m[12];
        this.m13 = m[13];
        this.m15 = m[15];
    }

    /**
     * Same as Drawable#isTouching. The rounding to 32 bits is there because that uses a Float32Array.
     * @param {number} x
     * @param {number} y
     * @returns {boolean}
     */
    isTouching (x, y) {
        if (!this.isSimple) {
            __point[0] = x;
            __point[1] = y;
            return Boolean(this.drawable.isTouching(__point));
        }
        const {width, height, data} = this;
        const d = (x * this.m3) + (y * this.m7) + this.m15;
        let localX = Math.fround(0.5 - (((x * this.m0) + (y * this.m4) + this.m12) / d));
        let localY = Math.fround((((x * this.m1) + (y * this.m5) + this.m13) / d) + 0.5);
        if (Math.abs(localX) < FLOATING_POINT_ERROR_ALLOWANCE) localX = 0;
        if (Math.abs(localY) < FLOATING_POINT_ERROR_ALLOWANCE) localY = 0;
        const column = Math.floor(localX * (width - 1));
        const row = Math.floor(localY * (height - 1));
        // Also true for NaN
        if (!(column >= -1 && row >= -1 && column < width && row < height)) return false;
        const start = (((row * width) + column) * 4) + 3;
        const hasColumn = column >= 0;
        const hasRow = row >= 0;
        if (hasColumn && hasRow && data[start] > 0) return true;
        if (this.isNearest) return false;
        const hasNextColumn = column + 1 < width;
        if (hasNextColumn && hasRow && data[start + 4] > 0) return true;
        if (row + 1 >= height) return false;
        const next = start + (width * 4);
        return (hasColumn && data[next] > 0) || (hasNextColumn && data[next + 4] > 0);
    }
}

/**
 * The color codes of the pixels of some drawables on top of each other.
 */
class Backdrop {
    constructor () {
        /** @type {Drawable[]} Top first */
        this.drawables = [];
        /** @type {number[]} */
        this.stateVersions = [];
        /** @type {number[]} */
        this.silhouetteVersions = [];
        this.background = [-1, -1, -1, -1];
        this.left = 0;
        this.bottom = 0;
        this.width = 0;
        this.height = 0;
        /** Color codes + 1 for each pixel, 0 if not known yet. */
        this.codes = new Uint16Array(0);
        // Rows that can have something other than 0
        this.firstRow = Infinity;
        this.lastRow = -1;
        this.lastUse = 0;
    }

    /**
     * @param {RenderWebGL} renderer
     * @param {Drawable[]} drawables
     * @returns {boolean} true if the colors of these drawables are here
     */
    isFor (renderer, drawables) {
        if (this.drawables.length !== drawables.length) return false;
        for (let i = 0; i < drawables.length; i++) {
            const drawable = drawables[i];
            if (
                this.drawables[i] !== drawable ||
                this.stateVersions[i] !== drawable.stateVersion ||
                this.silhouetteVersions[i] !== drawable.skin._silhouette.version
            ) return false;
        }
        const color = renderer._backgroundColor4f;
        for (let i = 0; i < 4; i++) if (this.background[i] !== color[i]) return false;
        return (
            this.left === Math.floor(renderer._xLeft) &&
            this.bottom === Math.floor(renderer._yBottom) &&
            this.width === Math.ceil(renderer._xRight) - this.left + 1 &&
            this.height === Math.ceil(renderer._yTop) - this.bottom + 1
        );
    }

    /**
     * Forget everything and start with other drawables.
     * @param {RenderWebGL} renderer
     * @param {Drawable[]} drawables
     */
    start (renderer, drawables) {
        this.drawables.length = drawables.length;
        this.stateVersions.length = drawables.length;
        this.silhouetteVersions.length = drawables.length;
        for (let i = 0; i < drawables.length; i++) {
            this.drawables[i] = drawables[i];
            this.stateVersions[i] = drawables[i].stateVersion;
            this.silhouetteVersions[i] = drawables[i].skin._silhouette.version;
        }
        for (let i = 0; i < 4; i++) this.background[i] = renderer._backgroundColor4f[i];
        this.left = Math.floor(renderer._xLeft);
        this.bottom = Math.floor(renderer._yBottom);
        const width = Math.ceil(renderer._xRight) - this.left + 1;
        const height = Math.ceil(renderer._yTop) - this.bottom + 1;
        if (this.width !== width || this.height !== height) {
            this.width = width;
            this.height = height;
            this.codes = new Uint16Array(width * height);
        } else if (this.firstRow <= this.lastRow) {
            this.codes.fill(0, this.firstRow * width, (this.lastRow + 1) * width);
        }
        this.firstRow = Infinity;
        this.lastRow = -1;
    }

    /**
     * @param {Rectangle} bounds
     * @returns {boolean}
     */
    contains (bounds) {
        return (
            bounds.left >= this.left && bounds.right < this.left + this.width &&
            bounds.bottom >= this.bottom && bounds.top < this.bottom + this.height
        );
    }
}

/**
 * Which colors a drawable is touching.
 */
class Answers {
    constructor () {
        // What the question was
        /** @type {Drawable|null} */
        this.drawable = null;
        /** 0xRRGGBB, or -1 if there is no mask */
        this.mask = -1;
        /** The question is about the background color, which needs other bounds. */
        this.isBackground = false;

        // If one of these is different now, the answers are outdated
        this.stateVersion = -1;
        this.changes = -1;
        this.silhouetteChanges = -1;
        this.offscreenTouching = false;
        this.allowPrivateSkinAccess = false;
        this.useGpuMode = null;

        /** For each color code: same as generation if the drawable is touching this color */
        this.colors = new Uint8Array(COLORS);
        this.generation = 0;

        // Where to look for more colors
        this.isComplete = false;
        this.bounds = new Rectangle();
        /** @type {Drawable[]} Top first */
        this.candidates = [];
        /**
         * The same ones like RenderWebGL#sampleColor4b wants them
         * @type {Array<{drawable: Drawable}>}
         */
        this.layers = [];
        this.x = 0;
        this.y = 0;
        /** Rows starting with this one are read from the GPU */
        this.gpuY = Infinity;
        this.lastUse = 0;
    }

    /** Forget all answers. */
    clear () {
        this.generation++;
        if (this.generation === 256) {
            this.colors.fill(0);
            this.generation = 1;
        }
        this.isComplete = false;
    }
}

class TouchingQueries {
    /**
     * @param {RenderWebGL} renderer
     */
    constructor (renderer) {
        this._renderer = renderer;
        /** @type {Answers[]} */
        this._answers = [];
        /** @type {Backdrop[]} */
        this._backdrops = [];
        this._uses = 0;

        this._shape = new Shape();
        /** @type {Shape[]} */
        this._otherShapes = [];
        /** @type {Drawable[]} */
        this._candidates = [];
        this._ownBounds = new Rectangle();
        this._bounds = new Rectangle();

        this._pixels = new Uint8Array(0);
        this._pixels32 = new Uint32Array(0);
    }

    /**
     * Same as RenderWebGL#_isTouchingColorSlow
     * @param {number} drawableID
     * @param {Array<number>} color3b
     * @param {Array<number>} [mask3b]
     * @returns {boolean|null} null if only the slow function knows
     */
    isTouchingColor (drawableID, color3b, mask3b) {
        const renderer = this._renderer;
        const drawable = renderer._allDrawables[drawableID];
        let mask = -1;
        if (mask3b) {
            mask = (mask3b[0] << 16) | (mask3b[1] << 8) | mask3b[2];
            if (
                mask3b[0] !== ((mask >> 16) & 255) || mask3b[1] !== ((mask >> 8) & 255) || mask3b[2] !== (mask & 255)
            ) return null;
        }
        const code = colorCode(color3b);
        const isBackground = code === colorCode(renderer._backgroundColor3b);

        let answers = this._findAnswers(drawable, mask, isBackground);
        if (answers === null) {
            answers = this._ask(drawable, mask, isBackground);
            if (answers === null) return null;
        }
        if (answers.colors[code] === answers.generation) return true;
        if (answers.isComplete) return false;
        return this._continue(answers, code, mask3b);
    }

    /**
     * @param {Drawable} drawable
     * @param {number} mask
     * @param {boolean} isBackground
     * @returns {Answers|null} null if there is nothing or if it is outdated
     */
    _findAnswers (drawable, mask, isBackground) {
        const renderer = this._renderer;
        const all = this._answers;
        for (let i = 0; i < all.length; i++) {
            const answers = all[i];
            if (
                answers.drawable === drawable &&
                answers.stateVersion === drawable.stateVersion &&
                answers.mask === mask &&
                answers.isBackground === isBackground &&
                answers.changes === renderer.changes &&
                answers.silhouetteChanges === Silhouette.changes &&
                answers.offscreenTouching === renderer.offscreenTouching &&
                answers.allowPrivateSkinAccess === renderer.allowPrivateSkinAccess &&
                answers.useGpuMode === renderer._useGpuMode
            ) {
                answers.lastUse = ++this._uses;
                return answers;
            }
        }
        return null;
    }

    /**
     * Prepare finding the colors that a drawable is touching.
     * @param {Drawable} drawable
     * @param {number} mask
     * @param {boolean} isBackground
     * @returns {Answers|null} null if there is a skin that we don't know
     */
    _ask (drawable, mask, isBackground) {
        const renderer = this._renderer;
        const ownBounds = this._getOwnBounds(drawable);
        const candidates = this._candidates;
        candidates.length = 0;
        if (ownBounds !== null) {
            const list = renderer._drawList;
            // Top first
            for (let i = list.length - 1; i >= 0; i--) {
                if (!this._addCandidate(drawable, renderer._allDrawables[list[i]])) return null;
            }
        }

        let answers;
        if (this._answers.length < MAX_ANSWERS) {
            answers = new Answers();
            this._answers.push(answers);
        } else {
            answers = this._answers[0];
            for (const i of this._answers) if (i.lastUse < answers.lastUse) answers = i;
        }
        answers.lastUse = ++this._uses;
        answers.clear();
        answers.drawable = drawable;
        answers.mask = mask;
        answers.isBackground = isBackground;

        answers.candidates.length = candidates.length;
        answers.layers.length = candidates.length;
        for (let i = 0; i < candidates.length; i++) {
            answers.candidates[i] = candidates[i];
            answers.layers[i] = {drawable: candidates[i]};
        }

        if (ownBounds === null || (candidates.length === 0 && !isBackground)) {
            answers.isComplete = true;
        } else {
            const {bounds} = answers;
            if (isBackground) {
                bounds.initFromBounds(ownBounds.left, ownBounds.right, ownBounds.bottom, ownBounds.top);
            } else {
                this._getCandidatesBounds(ownBounds, bounds);
            }
            this._prepare(drawable);
            answers.x = bounds.left;
            answers.y = bounds.bottom;
            answers.gpuY = bounds.bottom + this._getRowsForCPU(bounds, candidates.length + 1);
        }
        this._noteState(answers);
        return answers;
    }

    /**
     * @param {Answers} answers They are right for the current state of everything.
     */
    _noteState (answers) {
        const renderer = this._renderer;
        answers.stateVersion = answers.drawable.stateVersion;
        answers.changes = renderer.changes;
        answers.silhouetteChanges = Silhouette.changes;
        answers.offscreenTouching = renderer.offscreenTouching;
        answers.allowPrivateSkinAccess = renderer.allowPrivateSkinAccess;
        answers.useGpuMode = renderer._useGpuMode;
    }

    /**
     * @param {Rectangle} bounds
     * @param {number} layers
     * @returns {number} How many rows to do without the GPU
     */
    _getRowsForCPU (bounds, layers) {
        const max = this._renderer._getMaxPixelsForCPU();
        const {width} = bounds;
        if (max === 0) return 0;
        if (max === Infinity || width === 0) return Infinity;
        let rows = Math.max(0, Math.floor(max / (width * layers)) - 1);
        while (width * rows * layers < max) rows++;
        return rows;
    }

    /**
     * Same as RenderWebGL#_touchingBounds
     * @param {Drawable} drawable
     * @returns {Rectangle|null}
     */
    _getOwnBounds (drawable) {
        const renderer = this._renderer;
        const {skin} = drawable;
        if (!skin || !skin.getTexture([100, 100])) return null;
        const bounds = drawable.getFastBounds(this._ownBounds);
        if (!renderer.offscreenTouching) {
            bounds.clamp(renderer._xLeft, renderer._xRight, renderer._yBottom, renderer._yTop);
        }
        bounds.snapToInt();
        if (bounds.width === 0 || bounds.height === 0) return null;
        return bounds;
    }

    /**
     * Add something to this._candidates if it touches this._ownBounds.
     * @param {Drawable} drawable What the question is about
     * @param {Drawable} candidate
     * @returns {boolean} false if we don't know its skin
     */
    _addCandidate (drawable, candidate) {
        if (!candidate._visible || candidate === drawable) return true;
        if (candidate.touchingVersion !== candidate.stateVersion) this._updateCandidate(candidate);
        const kind = candidate.touchingKind;
        if (kind === KIND_IGNORED) return true;
        if (kind === KIND_UNKNOWN) return false;
        const bounds = this._ownBounds;
        const other = candidate.touchingBounds;
        if (
            bounds.left <= other.right && other.left <= bounds.right &&
            bounds.top >= other.bottom && other.top >= bounds.bottom &&
            (this._renderer.allowPrivateSkinAccess || !candidate.skin.private)
        ) {
            this._prepare(candidate);
            this._candidates.push(candidate);
        }
        return true;
    }

    /**
     * Update what _addCandidate() uses.
     * @param {Drawable} candidate
     */
    _updateCandidate (candidate) {
        const {skin} = candidate;
        if (!skin || skin instanceof TextBubbleSkin) {
            candidate.touchingKind = KIND_IGNORED;
        } else if (!isKnownSkin(skin)) {
            candidate.touchingKind = KIND_UNKNOWN;
        } else {
            candidate.updateMatrix();
            candidate.touchingKind = KIND_KNOWN;
            // This can make a larger silhouette. The slow functions also do that for all visible drawables.
            if (!(skin instanceof PenSkin)) skin.getTexture(candidate._scale);
            if (candidate.touchingBounds === null) candidate.touchingBounds = new Rectangle();
            candidate.getFastBounds(candidate.touchingBounds).snapToInt();
        }
        candidate.touchingVersion = candidate.stateVersion;
    }

    /**
     * Same as updateCPURenderAttributes(), but quick if nothing changed.
     * @param {Drawable} drawable
     */
    _prepare (drawable) {
        const {skin} = drawable;
        if (
            drawable.preparedVersion !== drawable.stateVersion ||
            skin._silhouette._lazyData !== null ||
            !isKnownSkin(skin) ||
            skin instanceof PenSkin
        ) {
            drawable.updateCPURenderAttributes();
            drawable.preparedVersion = drawable.stateVersion;
        }
    }

    /**
     * Same as RenderWebGL#_candidatesBounds
     * @param {Rectangle} ownBounds
     * @param {Rectangle} result
     */
    _getCandidatesBounds (ownBounds, result) {
        result.initFromBounds(Infinity, -Infinity, Infinity, -Infinity);
        for (let i = 0; i < this._candidates.length; i++) {
            const {left, right, bottom, top} = this._candidates[i].touchingBounds;
            result.left = Math.min(result.left, Math.max(left, ownBounds.left));
            result.right = Math.max(result.right, Math.min(right, ownBounds.right));
            result.bottom = Math.min(result.bottom, Math.max(bottom, ownBounds.bottom));
            result.top = Math.max(result.top, Math.min(top, ownBounds.top));
        }
    }

    /**
     * @param {Drawable[]} drawables
     * @returns {Backdrop}
     */
    _getBackdrop (drawables) {
        const renderer = this._renderer;
        let oldest = null;
        for (const backdrop of this._backdrops) {
            if (backdrop.isFor(renderer, drawables)) {
                backdrop.lastUse = ++this._uses;
                return backdrop;
            }
            if (oldest === null || backdrop.lastUse < oldest.lastUse) oldest = backdrop;
        }
        if (this._backdrops.length < MAX_BACKDROPS) {
            oldest = new Backdrop();
            this._backdrops.push(oldest);
        }
        oldest.start(renderer, drawables);
        oldest.lastUse = ++this._uses;
        return oldest;
    }

    /**
     * @param {Array<{drawable: Drawable}>} layers
     * @param {number} x
     * @param {number} y
     * @returns {number} Code of the color there
     */
    _sample (layers, x, y) {
        __point[0] = x;
        __point[1] = y;
        return colorCode(this._renderer.sampleColor4b(__point, layers, __color));
    }

    /**
     * Look for more colors until there is this one.
     * @param {Answers} answers
     * @param {number} code
     * @param {Array<number>} [mask3b]
     * @returns {boolean} Whether there is one
     */
    _continue (answers, code, mask3b) {
        const {bounds, candidates, layers, colors, generation, drawable} = answers;
        const {left, right, top} = bounds;
        const lastRow = Math.min(top, answers.gpuY - 1);
        if (answers.y <= lastRow) {
            const shape = this._shape;
            shape.load(drawable);
            const backdrop = this._getBackdrop(candidates);
            const canRemember = backdrop.contains(bounds);
            const {codes, width} = backdrop;
            const hasMask = answers.mask !== -1;
            let {x} = answers;
            for (let {y} = answers; y <= lastRow; y++) {
                const row = y - backdrop.bottom;
                const start = (row * width) - backdrop.left;
                if (canRemember) {
                    if (row < backdrop.firstRow) backdrop.firstRow = row;
                    if (row > backdrop.lastRow) backdrop.lastRow = row;
                }
                for (; x <= right; x++) {
                    if (hasMask ? !this._matchesMask(drawable, x, y, answers.mask) : !shape.isTouching(x, y)) continue;
                    let found;
                    if (canRemember) {
                        found = codes[start + x] - 1;
                        if (found === -1) {
                            found = this._sample(layers, x, y);
                            codes[start + x] = found + 1;
                        }
                    } else {
                        found = this._sample(layers, x, y);
                    }
                    colors[found] = generation;
                    if (found === code) {
                        answers.x = x + 1;
                        answers.y = y;
                        return true;
                    }
                }
                x = left;
            }
        }
        if (answers.gpuY <= top) {
            this._readFromGPU(answers, mask3b);
            this._noteState(answers);
        }
        answers.isComplete = true;
        return colors[code] === generation;
    }

    /**
     * @param {Drawable} drawable
     * @param {number} x
     * @param {number} y
     * @param {number} mask
     * @returns {boolean} See maskMatches() in RenderWebGL
     */
    _matchesMask (drawable, x, y, mask) {
        __point[0] = x;
        __point[1] = y;
        const color = Drawable.sampleColor4b(__point, drawable, __color, MASKED_EFFECTS);
        return color[3] > 0 && (((color[0] << 16) | (color[1] << 8) | color[2]) & 0xfcfcfc) === (mask & 0xfcfcfc);
    }

    /**
     * Find all colors in the rows that are too much work for the CPU.
     * @param {Answers} answers
     * @param {Array<number>} [mask3b]
     */
    _readFromGPU (answers, mask3b) {
        const renderer = this._renderer;
        const {bounds, candidates, colors, generation} = answers;
        const {width} = bounds;
        const height = bounds.height - (answers.gpuY - bounds.bottom);
        const count = width * height;
        if (count === 0) return;

        const ids = candidates.map(i => i.id).reverse();
        renderer._isTouchingColorGpuStart(answers.drawable.id, ids, bounds, null, mask3b);
        const gl = renderer.gl;
        if (this._pixels32.length < count) {
            this._pixels32 = new Uint32Array(count);
            this._pixels = new Uint8Array(this._pixels32.buffer);
        }
        const pixels = this._pixels32;
        // If the drawable is larger than the framebuffer, pixels outside of it aren't written.
        pixels.fill(0, 0, count);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, this._pixels);
        for (let i = 0; i < count; i++) {
            // 0xAABBGGRR. Transparent pixels are those that the drawable or the mask doesn't touch.
            const pixel = pixels[i];
            if (pixel > 0xffffff) {
                colors[((pixel & 0xf8) << 6) | ((pixel >>> 7) & 0x1f0) | ((pixel >>> 20) & 0xf)] = generation;
            }
        }
    }

    /**
     * Same as RenderWebGL#_isTouchingDrawablesSlow
     * @param {number} drawableID
     * @param {Array<number>} candidateIDs
     * @returns {boolean|null} null if only the slow function knows
     */
    isTouchingDrawables (drawableID, candidateIDs) {
        const renderer = this._renderer;
        const drawable = renderer._allDrawables[drawableID];
        if (!drawable._visible) return false;
        const ownBounds = this._getOwnBounds(drawable);
        if (ownBounds === null) return false;
        const candidates = this._candidates;
        candidates.length = 0;
        for (let i = candidateIDs.length - 1; i >= 0; i--) {
            if (!this._addCandidate(drawable, renderer._allDrawables[candidateIDs[i]])) return null;
        }
        const count = candidates.length;
        if (count === 0) return false;
        const bounds = this._bounds;
        this._getCandidatesBounds(ownBounds, bounds);
        this._prepare(drawable);

        const shape = this._shape;
        shape.load(drawable);
        const others = this._otherShapes;
        while (others.length < count) others.push(new Shape());
        for (let i = 0; i < count; i++) others[i].load(candidates[i]);

        const {left, right, bottom, top} = bounds;
        for (let y = bottom; y <= top; y++) {
            for (let x = left; x <= right; x++) {
                if (!shape.isTouching(x, y)) continue;
                for (let i = 0; i < count; i++) {
                    if (others[i].isTouching(x, y)) return true;
                }
            }
        }
        return false;
    }
}

TouchingQueries.isKnownSkin = isKnownSkin;
TouchingQueries.SHAPE_EFFECTS = SHAPE_EFFECTS;

module.exports = TouchingQueries;
