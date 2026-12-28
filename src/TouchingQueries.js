const twgl = require('twgl.js');

const BitmapSkin = require('./BitmapSkin');
const Drawable = require('./Drawable');
const EffectTransform = require('./EffectTransform');
const PenSkin = require('./PenSkin');
const Rectangle = require('./Rectangle');
const ShaderManager = require('./ShaderManager');
const Silhouette = require('./Silhouette');
const Skin = require('./Skin');
const SVGSkin = require('./SVGSkin');
const TextBubbleSkin = require('./TextBubbleSkin');

/**
 * @fileoverview
 * Quick versions of the slow functions in RenderWebGL for touching blocks. The answers are always the same, but these
 * remember things from one question to the next:
 * - The shape of a drawable while it moves around
 * - The bounds of all other drawables
 * - The colors of the pixels behind a drawable, for when it moves around in front of something that stays the same
 * - Where groups of drawables that stay the same are
 * - All colors that a large drawable is touching, for scripts that ask for many of them at the same place
 *
 * To know whether something changed there are:
 * - RenderWebGL#changes, which goes up when something visible changes
 * - Drawable#ownChanges, which is how many of these were about that drawable
 * - Drawable#stateVersion, which goes up when anything about that drawable changes
 * - Drawable#shapeVersion, which is the same without its position
 * - Silhouette#version and Silhouette.changes, because drawing something in a larger size makes a better silhouette
 *
 * Skins from extensions could do anything, so these are left to the slow functions.
 */

/** How many colors colorCode() can tell apart */
const COLORS = 1 << 14;

/** How many questions to remember all colors for */
const MAX_ANSWERS = 8;

/** Don't remember all colors for questions about at most this many pixels, because looking again is quick. */
const SMALL_AREA = 256;

/**
 * Skins that only change their silhouette in ways we know about, and their original methods.
 * @type {Map<Function, {updateSilhouette: Function, useNearest: Function}>}
 */
const KNOWN_SKINS = new Map([BitmapSkin, SVGSkin, PenSkin].map(i => [i, {
    updateSilhouette: i.prototype.updateSilhouette,
    useNearest: i.prototype.useNearest
}]));

const originalDrawable = Object.assign({}, ...[
    '_isTouchingNever', '_isTouchingNearest', '_isTouchingLinear', 'updateCPURenderAttributes', 'updateMatrix',
    'getFastBounds', 'getBounds', 'getAABB', 'needsConvexHullPoints', '_calculateTransform', '_getTransformedHullPoints'
].map(name => ({[name]: Drawable.prototype[name]})));

const originalSkin = {
    isTouchingNearest: Skin.prototype.isTouchingNearest,
    isTouchingLinear: Skin.prototype.isTouchingLinear
};

const originalSilhouette = {
    isTouchingNearest: Silhouette.prototype.isTouchingNearest,
    isTouchingLinear: Silhouette.prototype.isTouchingLinear,
    colorAtNearest: Silhouette.prototype.colorAtNearest
};

/**
 * @param {Drawable} drawable It has a skin.
 * @returns {boolean} true if everything that decides which pixels it touches is as we know it
 */
const hasUsualMethods = drawable => {
    const {skin, isTouching} = drawable;
    const known = KNOWN_SKINS.get(skin.constructor);
    if (typeof known === 'undefined') return false;
    const silhouette = skin._silhouette;
    return (
        skin.updateSilhouette === known.updateSilhouette &&
        skin.useNearest === known.useNearest &&
        skin.isTouchingNearest === originalSkin.isTouchingNearest &&
        skin.isTouchingLinear === originalSkin.isTouchingLinear &&
        silhouette.isTouchingNearest === originalSilhouette.isTouchingNearest &&
        silhouette.isTouchingLinear === originalSilhouette.isTouchingLinear &&
        // Skins that aren't loaded yet have the other one.
        (
            silhouette.colorAtNearest === originalSilhouette.colorAtNearest ||
            silhouette.colorAtNearest === Silhouette.returnNothing
        ) &&
        (
            isTouching === originalDrawable._isTouchingNearest ||
            isTouching === originalDrawable._isTouchingLinear ||
            isTouching === originalDrawable._isTouchingNever
        ) &&
        drawable._isTouchingNearest === originalDrawable._isTouchingNearest &&
        drawable._isTouchingLinear === originalDrawable._isTouchingLinear &&
        drawable.updateCPURenderAttributes === originalDrawable.updateCPURenderAttributes &&
        drawable.updateMatrix === originalDrawable.updateMatrix &&
        drawable.getFastBounds === originalDrawable.getFastBounds &&
        drawable.getBounds === originalDrawable.getBounds &&
        drawable.getAABB === originalDrawable.getAABB &&
        drawable.needsConvexHullPoints === originalDrawable.needsConvexHullPoints &&
        drawable._calculateTransform === originalDrawable._calculateTransform &&
        drawable._getTransformedHullPoints === originalDrawable._getTransformedHullPoints
    );
};

/**
 * Extensions can replace methods of all drawables and skins, or of a single one, at any time. So this has to be called
 * for each question. It remembers the result until TouchingQueries.checks goes up.
 * @param {Drawable} drawable It has a skin.
 * @returns {boolean} Same as hasUsualMethods()
 */
const isUsual = drawable => {
    if (drawable.checked === TouchingQueries.checks) return true;
    if (!hasUsualMethods(drawable)) return false;
    drawable.checked = TouchingQueries.checks;
    return true;
};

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

/** If a drawable is larger than this, pixels outside of its bounds could have a color because of rounding. */
const MAX_EXACT_SIZE = 1e5;

/** If a drawable moves in equal steps, find out the colors in up to this many of its next places at once. */
const MAX_LOOK_AHEAD = 64;

/** Only do that if there are at most this many pixels per place. */
const MAX_LOOK_AHEAD_AREA = 64;

/** How many groups of drawables to remember a Mask for */
const MAX_MASKS = 12;

// Values in Mask#pixels, along with UNKNOWN
const EMPTY = 1;
const FULL = 2;
const AMBIGUOUS_MASK = 3;

const GHOST = ShaderManager.EFFECT_INFO.ghost.mask;

// Special values in Scene#codes. Others are color codes + 1.
const UNKNOWN = 0;
/** The color depends on which drawables are candidates. */
const AMBIGUOUS = 0xffff;

const __point = twgl.v3.create();
const __color = new Uint8ClampedArray(4);
const __blended = new Uint8ClampedArray(4);

/**
 * Two colors have the same code if colorMatches() in RenderWebGL is true for them.
 * @param {ArrayLike<number>} color
 * @returns {number} 0 to COLORS - 1
 */
const colorCode = color => (
    ((color[0] & 0b11111000) << 6) | ((color[1] & 0b11111000) << 1) | ((color[2] & 0b11110000) >> 4)
);

/**
 * Does the same calculations as Drawable, but remembers everything that stays the same while a drawable moves. Matrices
 * of drawables are full of zeros and ones, and these leave out all operations with them that do nothing.
 *
 * The rounding to 32 bits is there because Drawable uses Float32Arrays.
 */
class Shape {
    /**
     * @param {Drawable} drawable
     */
    constructor (drawable) {
        this.drawable = drawable;
        /** Value of drawable.shapeVersion that the matrix is for */
        this.version = -1;
        /** Value of drawable.shapeVersion that hasTexture is for */
        this.textureVersion = -1;
        /** Value of drawable.shapeVersion that the silhouette is for */
        this.preparedVersion = -1;

        this.hasTexture = false;
        /** If this is false, only the drawable itself can do the calculations. */
        this.isUsual = false;
        /** Same for isTouching() */
        this.isSimple = false;

        // Upper left of the model matrix
        this.m0 = 0.5;
        this.m1 = 0.5;
        this.m4 = 0.5;
        this.m5 = 0.5;
        // Rest of the model matrix, without the position
        this.offsetX = 0.5;
        this.offsetY = 0.5;
        // Bounds when it is at 0, 0
        this.minX = 0.5;
        this.maxX = 0.5;
        this.minY = 0.5;
        this.maxY = 0.5;
        this.hasHull = false;
        /** The width and height of the bounds are never larger, wherever the drawable is. */
        this.size = 0;
        // Half the size of the bounds without using the convex hull
        this.halfWidth = 0.5;
        this.halfHeight = 0.5;
        // Inverse matrix
        this.scale = 0.5;
        this.i0 = 0.5;
        this.i1 = 0.5;
        this.i4 = 0.5;
        this.i5 = 0.5;
        this.i12 = 0.5;
        this.i13 = 0.5;

        // Silhouette
        this.silhouetteVersion = -1;
        this.data = new Uint8ClampedArray(0);
        this.width = 0;
        this.height = 0;
        this.isNearest = false;
        /** isTouching() is false if a pixel is further away from the bounds than this. */
        this.reach = Infinity;
        /** The colors of the silhouette are what sampleColor4b() returns, apart from multiplying with alpha. */
        this.hasPlainColors = false;
        /** The colors of the silhouette are already multiplied with alpha. */
        this.isPremultiplied = false;

        // See wasAsked()
        this.askedVersion = -1;
        this.askedChanges = -1;
    }

    /**
     * @param {number} changes RenderWebGL#changes
     * @returns {boolean} Whether nothing changed since the last call.
     */
    wasAsked (changes) {
        const {stateVersion} = this.drawable;
        if (this.askedVersion === stateVersion && this.askedChanges === changes) return true;
        this.askedVersion = stateVersion;
        this.askedChanges = changes;
        return false;
    }

    /**
     * Update what the bounds need.
     */
    updateMatrix () {
        const {drawable} = this;
        if (this.version === drawable.shapeVersion) return;
        this.version = drawable.shapeVersion;
        if (drawable._transformDirty) drawable._calculateTransform();

        const matrix = drawable._uniforms.u_modelMatrix;
        const m0 = matrix[0];
        const m1 = matrix[1];
        const m4 = matrix[4];
        const m5 = matrix[5];
        this.m0 = m0;
        this.m1 = m1;
        this.m4 = m4;
        this.m5 = m5;
        const rotation = drawable._rotationMatrix;
        const adjusted = drawable._rotationAdjusted;
        this.offsetX = (rotation[0] * adjusted[0]) + (rotation[4] * adjusted[1]);
        this.offsetY = (rotation[1] * adjusted[0]) + (rotation[5] * adjusted[1]);

        // See Rectangle#initFromModelMatrix
        this.halfWidth = Math.abs(0.5 * m0) + Math.abs(0.5 * m4);
        this.halfHeight = Math.abs(0.5 * m1) + Math.abs(0.5 * m5);
        this.hasHull = !drawable.needsConvexHullPoints();
        if (this.hasHull) {
            // See Drawable#_getTransformedHullPoints
            const size = drawable.skin.size;
            const halfXPixel = 1 / size[0] / 2;
            const halfYPixel = 1 / size[1] / 2;
            this.minX = Infinity;
            this.maxX = -Infinity;
            this.minY = Infinity;
            this.maxY = -Infinity;
            for (const point of drawable._convexHullPoints) {
                const pointX = Math.fround(0.5 + (-point[0] / size[0]) - halfXPixel);
                const pointY = Math.fround((point[1] / size[1]) - 0.5 + halfYPixel);
                const x = (pointX * m0) + (pointY * m4);
                const y = (pointX * m1) + (pointY * m5);
                this.minX = Math.min(this.minX, x);
                this.maxX = Math.max(this.maxX, x);
                this.minY = Math.min(this.minY, y);
                this.maxY = Math.max(this.maxY, y);
            }
        } else {
            this.minX = -this.halfWidth;
            this.maxX = this.halfWidth;
            this.minY = -this.halfHeight;
            this.maxY = this.halfHeight;
        }

        const scale = 1 / ((m0 * m5) - (m4 * m1));
        this.scale = scale;
        this.i0 = Math.fround(scale * m5);
        this.i1 = Math.fround(scale * -m1);
        this.i4 = Math.fround(scale * -m4);
        this.i5 = Math.fround(scale * m0);
        // The bounds are moved to integers.
        this.size = Math.ceil(Math.max(this.maxX - this.minX, this.maxY - this.minY)) + 2;
        // Multiplying with 0 makes NaN if one of them is infinite or NaN.
        this.isUsual = (
            (this.halfWidth + this.halfHeight) * 0 === 0 &&
            (this.minX + this.maxX + this.minY + this.maxY + this.offsetX + this.offsetY) * 0 === 0 &&
            (this.i0 + this.i1 + this.i4 + this.i5 + scale) * 0 === 0 &&
            scale !== 0
        );
    }

    /**
     * Same as Drawable#getFastBounds. Call updateMatrix() first.
     * @param {Rectangle} result
     */
    getBounds (result) {
        const position = this.drawable._position;
        const x = position[0];
        const y = position[1];
        if (!this.isUsual || (x + y) * 0 !== 0) {
            this.drawable.getFastBounds(result);
            return;
        }
        const m12 = Math.fround(this.offsetX + x);
        const m13 = Math.fround(this.offsetY + y);
        if (this.hasHull) {
            result.left = Math.fround(this.minX + m12);
            result.right = Math.fround(this.maxX + m12);
            result.bottom = Math.fround(this.minY + m13);
            result.top = Math.fround(this.maxY + m13);
        } else {
            result.left = this.minX + m12;
            result.right = this.maxX + m12;
            result.bottom = this.minY + m13;
            result.top = this.maxY + m13;
        }
    }

    /**
     * @returns {boolean} Whether prepare() has nothing to do except for the position. Otherwise it can make a larger
     * silhouette. That has an effect on later questions, so it should only happen when the slow functions do it too.
     */
    isPrepared () {
        return this.preparedVersion === this.drawable.shapeVersion && this.drawable.skin._silhouette._lazyData === null;
    }

    /**
     * Prepare for isTouching() and matchesMask(). Call updateMatrix() first. isUsual() has to be true for the drawable.
     */
    prepare () {
        const {drawable} = this;
        const {skin} = drawable;
        const silhouette = skin._silhouette;
        if (this.preparedVersion !== this.version || silhouette._lazyData !== null) {
            drawable.updateCPURenderAttributes();
            this.preparedVersion = this.version;
            this.silhouetteVersion = -1;
        }
        if (this.silhouetteVersion !== silhouette.version) {
            this.silhouetteVersion = silhouette.version;
            this.isNearest = drawable.isTouching === drawable._isTouchingNearest;
            // The outermost pixels of silhouettes reach a bit out of the bounds. If there is only one in a row, that has
            // no end.
            const pixels = Math.min(silhouette._width, silhouette._height) - 1;
            const size = this.halfWidth + this.halfHeight;
            this.reach = this.isUsual && pixels > 0 && size < MAX_EXACT_SIZE ? ((size * 4) / pixels) + 2 : Infinity;
            this.isSimple = (
                this.isUsual && silhouette._colorData !== null &&
                (drawable.enabledEffects & SHAPE_EFFECTS) === 0
            );
            this.hasPlainColors = (
                this.isSimple && (drawable.enabledEffects & MASKED_EFFECTS) === 0 && !(skin instanceof PenSkin)
            );
            this.isPremultiplied = skin instanceof PenSkin;
            if (this.isSimple) {
                this.data = silhouette._colorData;
                this.width = silhouette._width;
                this.height = silhouette._height;
            }
        }

        const position = drawable._position;
        const x = position[0];
        const y = position[1];
        if (this.isSimple && (x + y) * 0 === 0) {
            const m12 = Math.fround(this.offsetX + x);
            const m13 = Math.fround(this.offsetY + y);
            this.i12 = Math.fround(this.scale * ((this.m4 * m13) - (m12 * this.m5)));
            this.i13 = Math.fround(this.scale * ((m12 * this.m1) - (this.m0 * m13)));
        } else {
            this.isSimple = false;
            this.hasPlainColors = false;
            // Try again the next time
            this.silhouetteVersion = -1;
            drawable.updateMatrix();
        }
    }

    /**
     * Call prepare() first.
     * @param {number} x
     * @param {number} y
     * @returns {boolean} false if isTouching() is false there for sure
     */
    isNear (x, y) {
        const position = this.drawable._position;
        return !(
            Math.abs(x - this.offsetX - position[0]) > this.halfWidth + this.reach ||
            Math.abs(y - this.offsetY - position[1]) > this.halfHeight + this.reach
        );
    }

    /**
     * Same as Drawable#isTouching. Call prepare() first.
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
        // See getLocalPosition() in Drawable
        let localX = Math.fround(0.5 - ((x * this.i0) + (y * this.i4) + this.i12));
        let localY = Math.fround(((x * this.i1) + (y * this.i5) + this.i13) + 0.5);
        if (Math.abs(localX) < FLOATING_POINT_ERROR_ALLOWANCE) localX = 0;
        if (Math.abs(localY) < FLOATING_POINT_ERROR_ALLOWANCE) localY = 0;

        // See Silhouette
        const {width, height, data} = this;
        const column = Math.floor(localX * (width - 1));
        const row = Math.floor(localY * (height - 1));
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

    /**
     * Where Silhouette#colorAtNearest gets the color of a pixel from. Call prepare() first, and only use this if isSimple.
     * @param {number} x
     * @param {number} y
     * @returns {number} Index in this.data, or -1 if the pixel is outside
     */
    getPixel (x, y) {
        let localX = Math.fround(0.5 - ((x * this.i0) + (y * this.i4) + this.i12));
        let localY = Math.fround(((x * this.i1) + (y * this.i5) + this.i13) + 0.5);
        if (Math.abs(localX) < FLOATING_POINT_ERROR_ALLOWANCE) localX = 0;
        if (Math.abs(localY) < FLOATING_POINT_ERROR_ALLOWANCE) localY = 0;
        if (!(localX >= 0 && localY >= 0 && localX <= 1 && localY <= 1)) return -1;
        const column = Math.floor(localX * (this.width - 1));
        const row = Math.floor(localY * (this.height - 1));
        return ((row * this.width) + column) * 4;
    }

    /**
     * Whether the color of a pixel is close enough to the mask, see maskMatches() in RenderWebGL. Call prepare() first.
     * @param {number} x
     * @param {number} y
     * @param {number} mask 0xRRGGBB
     * @returns {boolean}
     */
    matchesMask (x, y, mask) {
        if (this.hasPlainColors) {
            const start = this.getPixel(x, y);
            if (start === -1) return false;
            // See getColor4b() in Silhouette
            const {data} = this;
            const alpha = data[start + 3] / 255;
            __color[0] = data[start] * alpha;
            __color[1] = data[start + 1] * alpha;
            __color[2] = data[start + 2] * alpha;
            __color[3] = data[start + 3];
        } else {
            this.drawable.updateMatrix();
            __point[0] = x;
            __point[1] = y;
            Drawable.sampleColor4b(__point, this.drawable, __color, MASKED_EFFECTS);
        }
        return (
            __color[3] > 0 &&
            (((__color[0] << 16) | (__color[1] << 8) | __color[2]) & 0xfcfcfc) === (mask & 0xfcfcfc)
        );
    }
}

/**
 * @param {Drawable} drawable
 * @returns {Shape}
 */
const getShape = drawable => {
    if (drawable.touchingShape === null) drawable.touchingShape = new Shape(drawable);
    return drawable.touchingShape;
};

/**
 * Same as updateCPURenderAttributes(), but quick if nothing changed.
 * @param {Drawable} drawable Its skin is known.
 */
const prepareCandidate = drawable => {
    const {skin} = drawable;
    if (
        drawable.preparedVersion !== drawable.stateVersion ||
        skin._silhouette._lazyData !== null ||
        skin instanceof PenSkin
    ) {
        drawable.updateCPURenderAttributes();
        drawable.preparedVersion = drawable.stateVersion;
    }
};

/**
 * @param {Drawable} drawable Its skin is a PenSkin.
 * @returns {boolean} Whether the layer is where it always is in projects without extensions
 */
const isPenInPlace = drawable => {
    const {skin, _position: position, _scale: scale} = drawable;
    return (
        position[0] === 0 && position[1] === 0 && scale[0] === 100 && scale[1] === 100 && drawable._direction === 90 &&
        drawable.enabledEffects === 0 && skin._silhouette._lazyData === null &&
        skin._rotationCenter[0] === skin.size[0] / 2 && skin._rotationCenter[1] === skin.size[1] / 2
    );
};

/**
 * The pixelate effect needs the size of the skin, and the way it gets that also makes a texture with the skin's normal
 * size. If all others are smaller, that is a better silhouette. So the first pixel with this effect that something looks
 * at has an effect on later questions. Not looking at a pixel wouldn't be the same as before.
 * @param {Drawable} drawable
 * @returns {boolean}
 */
const canChangeSilhouette = drawable => (
    (drawable.enabledEffects & ShaderManager.EFFECT_INFO.pixelate.mask) !== 0 && !drawable.skin.hasTexture(100, 100)
);

/**
 * Update the properties of a drawable for when others touch it.
 * @param {Drawable} candidate
 */
const updateCandidate = candidate => {
    const {skin} = candidate;
    if (!skin || skin instanceof TextBubbleSkin) {
        candidate.touchingKind = KIND_IGNORED;
    } else if (isUsual(candidate) && !canChangeSilhouette(candidate)) {
        candidate.touchingKind = KIND_KNOWN;
        // This can make a larger silhouette. The slow functions also do that for all visible drawables.
        if (!(skin instanceof PenSkin)) skin.getTexture(candidate._scale);
        const shape = getShape(candidate);
        shape.updateMatrix();
        if (candidate.touchingBounds === null) candidate.touchingBounds = new Rectangle();
        shape.getBounds(candidate.touchingBounds);
        candidate.touchingBounds.snapToInt();
    } else {
        candidate.touchingKind = KIND_UNKNOWN;
        // Try again the next time, because replaced methods can also be restored.
        candidate.touchingVersion = -1;
        return;
    }
    candidate.touchingVersion = candidate.stateVersion;
};

/**
 * All visible drawables, and the colors of the pixels where they are on top of each other.
 */
class Scene {
    /**
     * @param {RenderWebGL} renderer
     */
    constructor (renderer) {
        this._renderer = renderer;

        /** @type {Drawable|null} The one that asks, if it is visible. Its color doesn't matter. */
        this.excluded = null;
        // If one of these is different now, this is outdated
        this._changes = -1;
        this._silhouetteChanges = -1;
        this._allowPrivateSkinAccess = true;

        /** There is a skin that we don't know. */
        this.isUnknown = false;

        /** The colors are only right in the area that update() was called with, because of pen lines. */
        this.isOnlyArea = false;

        /** @type {Drawable[]} Top first, including the excluded one */
        this.drawables = [];
        /** @type {Array<{drawable: Drawable}>} The same ones like RenderWebGL#sampleColor4b wants them */
        this.layers = [];
        /** @type {number[]} */
        this._stateVersions = [];
        /** @type {number[]} */
        this._silhouetteVersions = [];
        /** Four numbers for each of them: left, right, bottom, top */
        this.bounds = new Float64Array(64);
        /** Same, but nothing is visible outside of these. The others come from the convex hull, which isn't exact. */
        this.outerBounds = new Float64Array(64);
        /** Argument of sampleColor4b() */
        this._layersThere = [];
        /** @type {Shape[]} */
        this._shapes = [];
        /** @type {boolean[]} Whether Shape#prepare was called */
        this._arePrepared = [];
        /**
         * this.codes is only right for drawables whose bounds aren't larger than this in any direction. They can't touch
         * others that are further away from a pixel.
         */
        this._maxSize = 0;
        /** Code of the color where nothing is + 1 */
        this._backgroundCode = 0;

        // The stage
        this._background = [-1, -1, -1, -1];
        this.left = 0;
        this.bottom = 0;
        this.width = 0;
        this.height = 0;
        /** For each pixel of the stage */
        this.codes = new Uint16Array(0);
        /**
         * Makes that array
         * @type {function(number): Uint16Array}
         */
        this.allocate = length => new Uint16Array(length);
        // Rows and columns that can have something other than 0
        this._firstRow = Infinity;
        this._lastRow = -1;
        this._firstColumn = Infinity;
        this._lastColumn = -1;

        /**
         * Indexes of drawables that can be somewhere in the area below. See look().
         * @type {number[]}
         */
        this._near = [];
        this._nearLeft = Infinity;
        this._nearRight = -Infinity;
        this._nearBottom = Infinity;
        this._nearTop = -Infinity;

        /** Goes up when getLayers() or anything else that sampling depends on could be different */
        this.revision = 0;

        /** Goes up when known colors were forgotten */
        this.losses = 0;

        /** See _forget() */
        this._forgotten = {left: 0, right: 0, bottom: 0, top: 0};
    }

    /**
     * Everything that is needed for doing the same as _sampleQuickly() somewhere else. Call useRows() before changing
     * this.codes there.
     * @returns {Array<{shape: Shape, index: number, isKnown: boolean, hasGhost: boolean, ghost: number}>} Top first.
     * index is for this.bounds and this.outerBounds. If isKnown is false, only sample() knows the color of pixels in
     * these bounds.
     */
    getLayers () {
        const result = [];
        for (let i = 0; i < this.drawables.length; i++) {
            const drawable = this.drawables[i];
            if (drawable === this.excluded) continue;
            const shape = this._shapes[i];
            const {enabledEffects} = drawable;
            const hasGhost = enabledEffects !== 0;
            result.push({
                shape,
                index: i,
                isKnown: this._arePrepared[i] && shape.isSimple && (enabledEffects & ~GHOST) === 0,
                hasGhost,
                ghost: hasGhost ? drawable.getUniforms().u_ghost : 1
            });
        }
        return result;
    }

    /** @returns {number} Largest size of the drawable that asks, see allowSize() */
    get maxSize () {
        return this._maxSize;
    }

    /** @returns {number} */
    get backgroundCode () {
        return this._backgroundCode;
    }

    /**
     * Call this before using anything else.
     * @param {Drawable} drawable The one that asks
     * @param {Rectangle|null} [area] If this is given, only use the colors of pixels in there.
     */
    update (drawable, area = null) {
        const renderer = this._renderer;
        if (this.codes.length !== this.width * this.height) this.codes = this.allocate(this.width * this.height);
        const excluded = drawable._visible ? drawable : null;
        const ownChanges = excluded === null ? 0 : drawable.ownChanges;
        if (
            !this.isOnlyArea &&
            this._changes === renderer.changes - ownChanges &&
            this.excluded === excluded &&
            this._silhouetteChanges === Silhouette.changes &&
            this._allowPrivateSkinAccess === renderer.allowPrivateSkinAccess
        ) return;

        // this.codes might be for another drawable now, which isn't a change of anything on the stage.
        if (renderer.touchingListener) renderer.touchingListener.forget();

        this._allowPrivateSkinAccess = renderer.allowPrivateSkinAccess;
        this.isUnknown = false;
        this.isOnlyArea = false;
        this._updateStage();

        const oldExcluded = this.excluded;
        this.excluded = excluded;
        // this._near could be wrong now
        this._nearLeft = Infinity;
        const {drawables} = this;
        const oldCount = drawables.length;
        const list = renderer._drawList;
        let count = 0;
        let isSame = true;
        for (let i = list.length - 1; i >= 0; i--) {
            const candidate = renderer._allDrawables[list[i]];
            if (!candidate._visible) continue;
            if (candidate !== excluded) {
                if (candidate.touchingVersion !== candidate.stateVersion) updateCandidate(candidate);
                const kind = candidate.touchingKind;
                if (kind === KIND_IGNORED) continue;
                if (kind === KIND_UNKNOWN) {
                    // Also start again the next time
                    this.isUnknown = true;
                    break;
                }
                if (!this._allowPrivateSkinAccess && candidate.skin.private) continue;
                // Draws waiting lines, and gets the pixels if they are different now.
                if (candidate.skin instanceof PenSkin) this._updatePen(candidate, area);
            }

            const isOld = count < oldCount && drawables[count] === candidate;
            if (!isOld) {
                isSame = false;
                drawables[count] = candidate;
                this.layers[count] = {drawable: candidate};
            }
            if (candidate === excluded) {
                // It could have been in the colors before.
                if (isSame && oldExcluded !== excluded) this._forget(count);
                this._stateVersions[count] = -1;
            } else {
                const {stateVersion} = candidate;
                const silhouetteVersion = candidate.skin._silhouette.version;
                if (
                    isOld && this._stateVersions[count] === stateVersion &&
                    this._silhouetteVersions[count] !== silhouetteVersion && candidate.skin instanceof PenSkin &&
                    candidate.skin.silhouetteChange.from === this._silhouetteVersions[count] &&
                    candidate.skin.silhouetteChange.to === silhouetteVersion
                ) {
                    this._silhouetteVersions[count] = silhouetteVersion;
                    if (isSame) this._forgetArea(candidate.skin.silhouetteChange);
                } else if (
                    !isOld || this._stateVersions[count] !== stateVersion ||
                    this._silhouetteVersions[count] !== silhouetteVersion
                ) {
                    if (isSame && this._stateVersions[count] !== -1) this._forget(count);
                    this._stateVersions[count] = stateVersion;
                    this._silhouetteVersions[count] = silhouetteVersion;
                    this._shapes[count] = getShape(candidate);
                    this._arePrepared[count] = false;
                    this._setBounds(count, candidate);
                    if (isSame) this._forget(count);
                }
            }
            count++;
        }
        drawables.length = count;
        this.layers.length = count;
        if (!isSame || count !== oldCount || this.isUnknown) {
            this._forgetAll();
            this._maxSize = 0;
        }

        // Drawing lines counted as a change
        this._changes = this.isUnknown ? -1 : renderer.changes - ownChanges;
        this._silhouetteChanges = Silhouette.changes;
    }

    /**
     * @param {Drawable} drawable Its skin is a PenSkin.
     * @param {Rectangle|null} area
     */
    _updatePen (drawable, area) {
        const {skin} = drawable;
        if (area === null || drawable.preparedVersion !== drawable.stateVersion || !isPenInPlace(drawable)) {
            prepareCandidate(drawable);
            return;
        }
        skin.updateSilhouetteArea(area.left, area.right, area.bottom, area.top);
        if (skin.hasOutdatedSquares) this.isOnlyArea = true;
    }

    /**
     * Call this before using the slow functions for a pixel in the area that update() was called with.
     * @param {Drawable} drawable
     */
    prepareLayer (drawable) {
        // That pixel is right, and getting all others would take long.
        if (this.isOnlyArea && drawable.skin instanceof PenSkin && isPenInPlace(drawable)) return;
        prepareCandidate(drawable);
    }

    /** Look at everything again the next time. */
    forgetState () {
        this._changes = -1;
    }

    /**
     * @returns {boolean} false if only the slow functions can answer questions
     */
    isUsual () {
        if (this.isUnknown) return false;
        const {drawables} = this;
        for (let i = 0; i < drawables.length; i++) if (!isUsual(drawables[i])) return false;
        return true;
    }

    /**
     * Forget everything if the background is different now.
     */
    _updateStage () {
        const renderer = this._renderer;
        const color = renderer._backgroundColor4f;
        const left = Math.floor(renderer._xLeft);
        const bottom = Math.floor(renderer._yBottom);
        const width = Math.ceil(renderer._xRight) - left + 1;
        const height = Math.ceil(renderer._yTop) - bottom + 1;
        let isSame = this.left === left && this.bottom === bottom && this.width === width && this.height === height;
        if (!isSame) {
            this.left = left;
            this.bottom = bottom;
            this.width = width;
            this.height = height;
            this.codes = this.allocate(width * height);
            this._firstRow = 0;
            this._lastRow = height - 1;
            this._firstColumn = 0;
            this._lastColumn = width - 1;
        }
        for (let i = 0; i < 4; i++) {
            if (this._background[i] !== color[i]) {
                this._background[i] = color[i];
                isSame = false;
            }
        }
        if (!isSame) {
            this._forgetAll();
            this._layersThere.length = 0;
            this._backgroundCode = colorCode(renderer.sampleColor4b(__point, this._layersThere, __color)) + 1;
        }
    }

    /**
     * @param {number} index
     * @param {Drawable} drawable updateCandidate() was called for it.
     */
    _setBounds (index, drawable) {
        if (this.bounds.length <= index * 4) {
            const {bounds, outerBounds: outer} = this;
            this.bounds = new Float64Array(bounds.length * 2);
            this.bounds.set(bounds);
            this.outerBounds = new Float64Array(outer.length * 2);
            this.outerBounds.set(outer);
        }
        const {bounds, outerBounds: outer} = this;
        const {left, right, bottom, top} = drawable.touchingBounds;
        bounds[index * 4] = left;
        bounds[(index * 4) + 1] = right;
        bounds[(index * 4) + 2] = bottom;
        bounds[(index * 4) + 3] = top;

        const shape = getShape(drawable);
        const x = Math.fround(shape.offsetX + drawable._position[0]);
        const y = Math.fround(shape.offsetY + drawable._position[1]);
        if (
            !shape.isUsual || !(shape.halfWidth + shape.halfHeight + Math.abs(x) + Math.abs(y) < MAX_EXACT_SIZE)
        ) {
            outer[index * 4] = -Infinity;
            outer[(index * 4) + 1] = Infinity;
            outer[(index * 4) + 2] = -Infinity;
            outer[(index * 4) + 3] = Infinity;
        } else {
            outer[index * 4] = Math.min(left, Math.floor(x - shape.halfWidth));
            outer[(index * 4) + 1] = Math.max(right, Math.ceil(x + shape.halfWidth));
            outer[(index * 4) + 2] = Math.min(bottom, Math.floor(y - shape.halfHeight));
            outer[(index * 4) + 3] = Math.max(top, Math.ceil(y + shape.halfHeight));
        }
    }

    /**
     * Forget the colors where a drawable is.
     * @param {number} index
     */
    _forget (index) {
        const {outerBounds: outer, _forgotten: area} = this;
        area.left = outer[index * 4];
        area.right = outer[(index * 4) + 1];
        area.bottom = outer[(index * 4) + 2];
        area.top = outer[(index * 4) + 3];
        this._forgetArea(area);
    }

    /**
     * Forget the colors in an area.
     * @param {{left: number, right: number, bottom: number, top: number}} area
     */
    _forgetArea (area) {
        this.revision++;
        const left = Math.max(this._firstColumn, area.left - this.left);
        const right = Math.min(this._lastColumn, area.right - this.left);
        const first = Math.max(this._firstRow, area.bottom - this.bottom);
        const last = Math.min(this._lastRow, area.top - this.bottom);
        if (left > right || first > last) return;
        if (
            left === this._firstColumn && right === this._lastColumn && first === this._firstRow && last === this._lastRow
        ) {
            this._clear();
        } else {
            this._fill(left, right, first, last);
        }
    }

    /**
     * Forget a rectangle of this.codes.
     * @param {number} left
     * @param {number} right
     * @param {number} first
     * @param {number} last
     */
    _fill (left, right, first, last) {
        const {codes, width} = this;
        this.losses++;
        if (left === 0 && right === width - 1) {
            codes.fill(UNKNOWN, first * width, (last + 1) * width);
            return;
        }
        for (let row = first; row <= last; row++) {
            codes.fill(UNKNOWN, (row * width) + left, (row * width) + right + 1);
        }
    }

    /** Forget everything in this.codes. If only a few pixels are known, this is quick. */
    _clear () {
        if (this._firstRow <= this._lastRow && this._firstColumn <= this._lastColumn) {
            this._fill(this._firstColumn, this._lastColumn, this._firstRow, this._lastRow);
        }
        this._firstRow = Infinity;
        this._lastRow = -1;
        this._firstColumn = Infinity;
        this._lastColumn = -1;
    }

    _forgetAll () {
        this.revision++;
        this._clear();
    }

    /**
     * Call this before using this.codes for another drawable.
     * @param {number} size Largest width or height of its bounds
     */
    allowSize (size) {
        if (size <= this._maxSize) return;
        if (this._renderer.touchingListener) this._renderer.touchingListener.forget();
        this._maxSize = Math.max(4, 2 ** Math.ceil(Math.log2(size)));
        this._forgetAll();
    }

    /**
     * @param {number} index
     * @param {number} x
     * @param {number} y
     * @returns {boolean} true if the asking drawable can't be touching this one while it has a pixel there
     */
    _isFar (index, x, y) {
        const {bounds, _maxSize: size} = this;
        const start = index * 4;
        return (
            x < bounds[start] - size || x > bounds[start + 1] + size ||
            y < bounds[start + 2] - size || y > bounds[start + 3] + size
        );
    }

    /**
     * Prepare for using this.codes.
     * @param {Rectangle} bounds
     * @returns {boolean} false if some of these pixels have no place there
     */
    use (bounds) {
        const {left, right, bottom, top} = bounds;
        if (
            left < this.left || right >= this.left + this.width ||
            bottom < this.bottom || top >= this.bottom + this.height
        ) return false;
        if (bottom - this.bottom < this._firstRow) this._firstRow = bottom - this.bottom;
        if (top - this.bottom > this._lastRow) this._lastRow = top - this.bottom;
        if (left - this.left < this._firstColumn) this._firstColumn = left - this.left;
        if (right - this.left > this._lastColumn) this._lastColumn = right - this.left;
        return true;
    }

    /**
     * Call this before sample() is used for many pixels in an area. It works everywhere, but is quicker there, because it
     * doesn't have to look at drawables that are somewhere else. Projects can have hundreds of clones.
     * @param {number} left
     * @param {number} right
     * @param {number} bottom
     * @param {number} top
     */
    look (left, right, bottom, top) {
        const {outerBounds: outer, _near: near} = this;
        let count = 0;
        for (let i = 0; i < this.drawables.length; i++) {
            const start = i * 4;
            if (left > outer[start + 1] || right < outer[start] || bottom > outer[start + 3] || top < outer[start + 2]) {
                continue;
            }
            near[count++] = i;
        }
        near.length = count;
        this._nearLeft = left;
        this._nearRight = right;
        this._nearBottom = bottom;
        this._nearTop = top;
    }

    /**
     * Same as RenderWebGL#sampleColor4b with all drawables whose bounds contain the pixel.
     * @param {number} x
     * @param {number} y
     * @returns {number} Code of the color there + 1, or UNKNOWN if it's more complicated
     */
    _sampleQuickly (x, y) {
        const {drawables, bounds, outerBounds: outer, _shapes: shapes, _arePrepared: arePrepared, _near: near} = this;
        if (x < this._nearLeft || x > this._nearRight || y < this._nearBottom || y > this._nearTop) {
            this.look(-Infinity, Infinity, -Infinity, Infinity);
        }
        const count = near.length;
        // The rounding of these arrays matters.
        const result = __blended;
        const color = __color;
        let blendAlpha = 1;
        for (let n = 0; n < count; n++) {
            const i = near[n];
            const start = i * 4;
            if (x < outer[start] || x > outer[start + 1] || y < outer[start + 2] || y > outer[start + 3]) continue;
            if (drawables[i] === this.excluded) continue;
            if (
                x < bounds[start] || x > bounds[start + 1] || y < bounds[start + 2] || y > bounds[start + 3]
            ) {
                if (this._isFar(i, x, y)) continue;
                return UNKNOWN;
            }
            const shape = shapes[i];
            if (!arePrepared[i]) {
                shape.updateMatrix();
                shape.prepare();
                arePrepared[i] = true;
                this.revision++;
            }
            if (!shape.isSimple) return UNKNOWN;
            const at = shape.getPixel(x, y);
            if (at === -1) continue;
            const {data, drawable, isPremultiplied} = shape;
            const alpha = data[at + 3];
            if (alpha === 0 && !isPremultiplied) continue;
            const {enabledEffects} = drawable;
            if (blendAlpha === 1 && alpha === 255 && enabledEffects === 0) {
                // Usually nothing is transparent, so only one drawable matters.
                return (
                    ((data[at] & 0b11111000) << 6) | ((data[at + 1] & 0b11111000) << 1) | (data[at + 2] >> 4)
                ) + 1;
            }
            if (blendAlpha === 1) {
                result[0] = 0;
                result[1] = 0;
                result[2] = 0;
            }
            // See getColor4b() in Silhouette
            const factor = isPremultiplied ? 1 : alpha / 255;
            color[0] = data[at] * factor;
            color[1] = data[at + 1] * factor;
            color[2] = data[at + 2] * factor;
            color[3] = alpha;
            if (enabledEffects !== 0) EffectTransform.transformColor(drawable, color);
            result[0] += color[0] * blendAlpha;
            result[1] += color[1] * blendAlpha;
            result[2] += color[2] * blendAlpha;
            blendAlpha *= 1 - (color[3] / 255);
            if (blendAlpha === 0) return colorCode(result) + 1;
            // So that it isn't mistaken for the first one. Nothing visible was added.
            if (blendAlpha === 1 && (color[0] !== 0 || color[1] !== 0 || color[2] !== 0)) return UNKNOWN;
        }
        if (blendAlpha === 1) return this._backgroundCode;
        const background = this._renderer._backgroundColor4f;
        result[0] += 255 * background[0] * blendAlpha;
        result[1] += 255 * background[1] * blendAlpha;
        result[2] += 255 * background[2] * blendAlpha;
        return colorCode(result) + 1;
    }

    /**
     * Prepare for using all columns of more rows of this.codes.
     * @param {number} bottom
     * @param {number} top
     */
    useRows (bottom, top) {
        this._firstRow = Math.min(this._firstRow, bottom - this.bottom);
        this._lastRow = Math.max(this._lastRow, top - this.bottom);
        this._firstColumn = 0;
        this._lastColumn = this.width - 1;
    }

    /**
     * @param {number} x
     * @param {number} y
     * @returns {number} Code of the color there + 1, or AMBIGUOUS
     */
    sample (x, y) {
        const {drawables, bounds, outerBounds: outer, _layersThere: layers, _near: near} = this;
        // This also calls look() if that is necessary.
        const quick = this._sampleQuickly(x, y);
        if (quick !== UNKNOWN) return quick;
        __point[0] = x;
        __point[1] = y;
        let count = 0;
        for (let n = 0; n < near.length; n++) {
            const i = near[n];
            const start = i * 4;
            const drawable = drawables[i];
            if (drawable === this.excluded) continue;
            if (x < outer[start] || x > outer[start + 1] || y < outer[start + 2] || y > outer[start + 3]) continue;
            this.prepareLayer(drawable);
            if (
                x >= bounds[start] && x <= bounds[start + 1] && y >= bounds[start + 2] && y <= bounds[start + 3]
            ) {
                layers[count++] = this.layers[i];
            } else if (!this._isFar(i, x, y)) {
                // The slow functions only see this if the asking drawable intersects with the bounds.
                const color = Drawable.sampleColor4b(__point, drawable, __color);
                if (color[0] !== 0 || color[1] !== 0 || color[2] !== 0 || color[3] !== 0) return AMBIGUOUS;
            }
        }
        layers.length = count;
        return colorCode(this._renderer.sampleColor4b(__point, layers, __color)) + 1;
    }
}

/**
 * The pixels of the stage where at least one drawable of a group is.
 */
class Mask {
    constructor () {
        /** @type {Drawable[]} */
        this.drawables = [];
        /** @type {number[]} */
        this._stateVersions = [];
        /** @type {number[]} */
        this._silhouetteVersions = [];
        /** @type {boolean[]} Whether Shape#prepare was called */
        this._arePrepared = [];
        this.left = 0;
        this.bottom = 0;
        this.width = 0;
        this.height = 0;
        /** For each pixel of the stage */
        this.pixels = new Uint8Array(0);
        // Rows that can have something other than 0
        this._firstRow = Infinity;
        this._lastRow = -1;
        this.lastUse = 0;
        /** A new number each time that it forgets everything */
        this.version = 0;
    }

    /**
     * @param {Drawable[]} drawables
     * @returns {boolean} Whether this is about the same ones
     */
    isFor (drawables) {
        const count = drawables.length;
        if (this.drawables.length !== count) return false;
        for (let i = 0; i < count; i++) if (this.drawables[i] !== drawables[i]) return false;
        return true;
    }

    /**
     * Forget everything if something is different now.
     * @param {RenderWebGL} renderer
     * @param {Drawable[]} drawables
     */
    update (renderer, drawables) {
        const count = drawables.length;
        const left = Math.floor(renderer._xLeft);
        const bottom = Math.floor(renderer._yBottom);
        const width = Math.ceil(renderer._xRight) - left + 1;
        const height = Math.ceil(renderer._yTop) - bottom + 1;
        let isSame = (
            this.drawables.length === count &&
            this.left === left && this.bottom === bottom && this.width === width && this.height === height
        );
        this.drawables.length = count;
        for (let i = 0; i < count; i++) {
            const drawable = drawables[i];
            const silhouetteVersion = drawable.skin._silhouette.version;
            if (
                this.drawables[i] !== drawable || this._stateVersions[i] !== drawable.stateVersion ||
                this._silhouetteVersions[i] !== silhouetteVersion
            ) {
                isSame = false;
                this.drawables[i] = drawable;
                this._stateVersions[i] = drawable.stateVersion;
                this._silhouetteVersions[i] = silhouetteVersion;
                this._arePrepared[i] = false;
            }
        }
        if (isSame) return;
        this.version++;
        if (this.width !== width || this.height !== height) {
            this.pixels = new Uint8Array(width * height);
        } else if (this._firstRow <= this._lastRow) {
            this.pixels.fill(UNKNOWN, this._firstRow * width, (this._lastRow + 1) * width);
        }
        this.left = left;
        this.bottom = bottom;
        this.width = width;
        this.height = height;
        this._firstRow = Infinity;
        this._lastRow = -1;
    }

    /**
     * @returns {Rectangle} look() is never FULL outside of this.
     */
    getBounds () {
        const result = new Rectangle();
        result.initFromBounds(Infinity, -Infinity, Infinity, -Infinity);
        for (const {touchingBounds} of this.drawables) Rectangle.union(result, touchingBounds, result);
        return result;
    }

    /**
     * Prepare for using some of the pixels.
     * @param {number} left
     * @param {number} right
     * @param {number} bottom
     * @param {number} top
     * @returns {boolean} false if some of them have no place there
     */
    use (left, right, bottom, top) {
        if (
            left < this.left || right >= this.left + this.width ||
            bottom < this.bottom || top >= this.bottom + this.height
        ) return false;
        this._firstRow = Math.min(this._firstRow, bottom - this.bottom);
        this._lastRow = Math.max(this._lastRow, top - this.bottom);
        return true;
    }

    /**
     * @param {number} x
     * @param {number} y
     * @returns {number} EMPTY, FULL, or AMBIGUOUS_MASK if something is only there outside of its bounds
     */
    look (x, y) {
        const {drawables} = this;
        let result = EMPTY;
        for (let i = 0; i < drawables.length; i++) {
            const drawable = drawables[i];
            const {left, right, bottom, top} = drawable.touchingBounds;
            const isInside = x >= left && x <= right && y >= bottom && y <= top;
            const shape = drawable.touchingShape;
            if (!this._arePrepared[i]) {
                shape.prepare();
                this._arePrepared[i] = true;
            }
            if ((isInside || shape.isNear(x, y)) && shape.isTouching(x, y)) {
                if (isInside) return FULL;
                result = AMBIGUOUS_MASK;
            }
        }
        return result;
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
        /** @type {Array<{drawable: Drawable}>} Top first */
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
        this._uses = 0;

        this._scene = new Scene(renderer);

        // Results of _findCandidates()
        /** @type {Array<{drawable: Drawable}>} */
        this._hits = [];
        this._hitBounds = new Rectangle();

        this._ownBounds = new Rectangle();
        /** @type {Shape[]} */
        this._otherShapes = [];

        this._isWaitingForEnd = false;

        // See _lookAhead()
        this._lastLeft = 0;
        this._lastBottom = 0;
        this._stepX = 0;
        this._stepY = 0;
        this._steps = 1;
        this._lastLosses = 0;

        /** @type {Mask[]} */
        this._masks = [];
        /** @type {Drawable[]} */
        this._group = [];
        // What the last question about touching drawables used
        /** @type {Drawable|null} */
        this._maskDrawable = null;
        /** @type {Mask|null} */
        this._lastMask = null;

        this._pixels = new Uint8Array(0);
        this._pixels32 = new Uint32Array(0);
    }

    /**
     * Call this first for each question. Methods could have been replaced since the last one, unless somebody promised to
     * call RenderWebGL#noteForeignCode. Even then, others can do it after the current task ends.
     */
    _startQuestion () {
        if (!this._renderer.touchingListener) {
            TouchingQueries.checks++;
        } else if (!this._isWaitingForEnd) {
            this._isWaitingForEnd = true;
            TouchingQueries.checks++;
            Promise.resolve().then(() => {
                this._isWaitingForEnd = false;
            });
        }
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

        this._startQuestion();
        if (drawable.skin && !isUsual(drawable)) return null;
        const scene = this._scene;
        let answers = this._answers.length === 0 ? null : this._findAnswers(drawable, mask, isBackground);
        if (answers !== null) {
            scene.update(drawable, answers.bounds);
            if (!scene.isUsual()) return null;
        } else {
            const shape = this._getOwnShape(drawable);
            if (shape === null) return false;
            if (canChangeSilhouette(drawable)) return null;
            scene.update(drawable, this._ownBounds);
            if (!scene.isUsual()) return null;

            const maxPixels = renderer._getMaxPixelsForCPU();
            const own = this._ownBounds;
            scene.allowSize(shape.isUsual ? shape.size : Infinity);
            const {width: ownWidth, height: ownHeight} = own;
            if (
                (ownWidth + 1) * (ownHeight + 1) <= SMALL_AREA &&
                ownWidth * ownHeight * (scene.drawables.length + 1) < maxPixels &&
                shape.isPrepared()
            ) {
                shape.prepare();
                return this._look(shape, own, code, mask, isBackground, false);
            }

            this._findCandidates();
            const layers = this._hits.length + 1;
            if (layers === 1 && !isBackground) return false;
            shape.prepare();
            // Everything behind the drawable is relevant when looking for the background's color.
            const bounds = isBackground ? own : this._hitBounds;
            // Finding all colors takes longer than looking for one, so only do that if there is another question
            // before anything changes.
            if (
                ((bounds.width + 1) * (bounds.height + 1) <= SMALL_AREA || !shape.wasAsked(renderer.changes)) &&
                bounds.width * bounds.height * layers < maxPixels
            ) {
                return this._look(shape, bounds, code, mask, isBackground, true);
            }
            answers = this._startAnswers(drawable, mask, isBackground, bounds);
        }
        if (answers.colors[code] === answers.generation) return true;
        if (answers.isComplete) return false;
        return this._continue(answers, code, mask3b);
    }

    /**
     * Get the shape of the drawable that the question is about, and its bounds as this._ownBounds. Same as
     * RenderWebGL#_touchingBounds
     * @param {Drawable} drawable
     * @returns {Shape|null} null if it isn't touching anything
     */
    _getOwnShape (drawable) {
        const renderer = this._renderer;
        const shape = getShape(drawable);
        if (shape.textureVersion !== drawable.shapeVersion) {
            shape.textureVersion = drawable.shapeVersion;
            shape.hasTexture = Boolean(drawable.skin && drawable.skin.getTexture([100, 100]));
        }
        if (!shape.hasTexture) return null;
        shape.updateMatrix();
        const bounds = this._ownBounds;
        shape.getBounds(bounds);
        if (!renderer.offscreenTouching) {
            bounds.clamp(renderer._xLeft, renderer._xRight, renderer._yBottom, renderer._yTop);
        }
        bounds.snapToInt();
        return bounds.width === 0 || bounds.height === 0 ? null : shape;
    }

    /**
     * Find out which drawables intersect with this._ownBounds, and the bounds around all of these intersections.
     */
    _findCandidates () {
        const scene = this._scene;
        const {left, right, bottom, top} = this._ownBounds;
        const {drawables, bounds} = scene;
        const hits = this._hits;
        let count = 0;
        let newLeft = Infinity;
        let newRight = -Infinity;
        let newBottom = Infinity;
        let newTop = -Infinity;
        for (let i = 0; i < drawables.length; i++) {
            if (drawables[i] === scene.excluded) continue;
            const otherLeft = bounds[i * 4];
            const otherRight = bounds[(i * 4) + 1];
            const otherBottom = bounds[(i * 4) + 2];
            const otherTop = bounds[(i * 4) + 3];
            if (left <= otherRight && otherLeft <= right && top >= otherBottom && otherTop >= bottom) {
                hits[count++] = scene.layers[i];
                newLeft = Math.min(newLeft, Math.max(left, otherLeft));
                newRight = Math.max(newRight, Math.min(right, otherRight));
                newBottom = Math.min(newBottom, Math.max(bottom, otherBottom));
                newTop = Math.max(newTop, Math.min(top, otherTop));
            }
        }
        hits.length = count;
        this._hitBounds.initFromBounds(newLeft, newRight, newBottom, newTop);
    }

    /**
     * @param {Array<{drawable: Drawable}>} layers
     * @param {number} x
     * @param {number} y
     * @returns {number} Code of the color of exactly these drawables there + 1
     */
    _sample (layers, x, y) {
        for (let i = 0; i < layers.length; i++) this._scene.prepareLayer(layers[i].drawable);
        __point[0] = x;
        __point[1] = y;
        return colorCode(this._renderer.sampleColor4b(__point, layers, __color)) + 1;
    }

    /**
     * Look for a color without remembering which others are there.
     * @param {Shape} shape
     * @param {Rectangle} bounds
     * @param {number} code
     * @param {number} mask
     * @param {boolean} isBackground
     * @param {boolean} hasCandidates Whether _findCandidates() was called. If not, bounds can be too large. That's fine
     * because pixels where no candidate is have the color of the background.
     * @returns {boolean} Whether the shape touches this color
     */
    _look (shape, bounds, code, mask, isBackground, hasCandidates) {
        const {left, right, bottom, top} = bounds;
        const scene = this._scene;
        const canRemember = scene.use(bounds);
        const {codes, width} = scene;
        const wanted = code + 1;
        scene.look(left, right, bottom, top);
        let isNew = false;
        let isTouching = false;
         
        search:
        for (let y = bottom; y <= top; y++) {
            const start = ((y - scene.bottom) * width) - scene.left;
            for (let x = left; x <= right; x++) {
                // If the color is known, checking it is quicker than checking the shape.
                let found = canRemember ? codes[start + x] : UNKNOWN;
                if (found !== wanted && found !== UNKNOWN && found !== AMBIGUOUS) continue;
                if (mask === -1 ? !shape.isTouching(x, y) : !shape.matchesMask(x, y, mask)) continue;
                if (found === UNKNOWN) {
                    found = scene.sample(x, y);
                    if (canRemember) {
                        codes[start + x] = found;
                        isNew = true;
                    }
                }
                if (found === AMBIGUOUS) {
                    if (!hasCandidates) {
                        this._findCandidates();
                        hasCandidates = true;
                    }
                    const area = isBackground ? this._ownBounds : this._hitBounds;
                    if (x < area.left || x > area.right || y < area.bottom || y > area.top) continue;
                    found = this._sample(this._hits, x, y);
                }
                if (found === wanted) {
                    isTouching = true;
                     
                    break search;
                }
            }
        }
        if (isNew) this._lookAhead(shape, left, right, bottom, top, mask);
        return isTouching;
    }

    /**
     * A drawable was somewhere new. If it moves in equal steps, find out the colors in its next places.
     * @param {Shape} shape
     * @param {number} left
     * @param {number} right
     * @param {number} bottom
     * @param {number} top
     * @param {number} mask
     */
    _lookAhead (shape, left, right, bottom, top, mask) {
        if (this._scene.isOnlyArea) return;
        const stepX = left - this._lastLeft;
        const stepY = bottom - this._lastBottom;
        if (stepX === 0 && stepY === 0) return;
        const isSameStep = stepX === this._stepX && stepY === this._stepY;
        this._stepX = stepX;
        this._stepY = stepY;
        this._lastLeft = left;
        this._lastBottom = bottom;
        const scene = this._scene;
        // If something else changes between the questions, for example the backdrop, then the colors would be forgotten
        // before anything asks for them.
        const isStable = scene.losses === this._lastLosses;
        this._lastLosses = scene.losses;
        if (!isSameStep || !isStable) {
            this._steps = 1;
            return;
        }
        const area = (right - left + 1) * (top - bottom + 1);
        if (area > MAX_LOOK_AHEAD_AREA) return;
        this._steps = Math.min(this._steps * 2, MAX_LOOK_AHEAD);
        scene.look(
            left + Math.min(0, stepX * this._steps), right + Math.max(0, stepX * this._steps),
            bottom + Math.min(0, stepY * this._steps), top + Math.max(0, stepY * this._steps)
        );

        const {codes, width, height} = scene;
        let last = 0;
        for (let y = bottom; y <= top; y++) {
            for (let x = left; x <= right; x++) {
                if (mask === -1 ? !shape.isTouching(x, y) : !shape.matchesMask(x, y, mask)) continue;
                for (let i = 1; i <= this._steps; i++) {
                    const column = x + (stepX * i) - scene.left;
                    const row = y + (stepY * i) - scene.bottom;
                    if (column < 0 || column >= width || row < 0 || row >= height) break;
                    if (i > last) last = i;
                    const index = (row * width) + column;
                    if (codes[index] === UNKNOWN) codes[index] = scene.sample(column + scene.left, row + scene.bottom);
                }
            }
        }
        const otherBottom = bottom + (stepY * last);
        const otherTop = top + (stepY * last);
        scene.useRows(
            Math.max(scene.bottom, Math.min(bottom, otherBottom)),
            Math.min(scene.bottom + height - 1, Math.max(top, otherTop))
        );
        // The next new place should be right after these.
        this._lastLeft = left + (stepX * last);
        this._lastBottom = bottom + (stepY * last);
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
     * Prepare finding all the colors that a drawable is touching. Call _findCandidates() first.
     * @param {Drawable} drawable
     * @param {number} mask
     * @param {boolean} isBackground
     * @param {Rectangle} area
     * @returns {Answers}
     */
    _startAnswers (drawable, mask, isBackground, area) {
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
        answers.layers = this._hits.slice();
        const {bounds} = answers;
        bounds.initFromBounds(area.left, area.right, area.bottom, area.top);
        answers.x = bounds.left;
        answers.y = bounds.bottom;
        answers.gpuY = bounds.bottom + this._getRowsForCPU(bounds, answers.layers.length + 1);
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
     * Look for more colors until there is this one.
     * @param {Answers} answers
     * @param {number} code
     * @param {Array<number>} [mask3b]
     * @returns {boolean} Whether there is one
     */
    _continue (answers, code, mask3b) {
        const {bounds, layers, colors, generation, drawable, mask} = answers;
        const {left, right, top} = bounds;
        const lastRow = Math.min(top, answers.gpuY - 1);
        if (answers.y <= lastRow) {
            const shape = getShape(drawable);
            shape.updateMatrix();
            shape.prepare();
            const scene = this._scene;
            scene.update(drawable, bounds);
            scene.allowSize(shape.isUsual ? shape.size : Infinity);
            const canRemember = scene.use(bounds);
            const {codes, width} = scene;
            scene.look(left, right, bounds.bottom, lastRow);
            let {x} = answers;
            for (let {y} = answers; y <= lastRow; y++) {
                const start = ((y - scene.bottom) * width) - scene.left;
                for (; x <= right; x++) {
                    if (mask === -1 ? !shape.isTouching(x, y) : !shape.matchesMask(x, y, mask)) continue;
                    let found = canRemember ? codes[start + x] : UNKNOWN;
                    if (found === UNKNOWN) {
                        found = scene.sample(x, y);
                        if (canRemember) codes[start + x] = found;
                    }
                    if (found === AMBIGUOUS) found = this._sample(layers, x, y);
                    found--;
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
     * Find all colors in the rows that are too much work for the CPU.
     * @param {Answers} answers
     * @param {Array<number>} [mask3b]
     */
    _readFromGPU (answers, mask3b) {
        const renderer = this._renderer;
        const {bounds, colors, generation} = answers;
        const {width} = bounds;
        const height = bounds.height - (answers.gpuY - bounds.bottom);
        const count = width * height;
        if (count === 0) return;

        const ids = answers.layers.map(i => i.drawable.id).reverse();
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
     * @param {function(number): Uint16Array} allocate See RenderWebGL#setTouchingListener
     */
    useMemory (allocate) {
        const scene = this._scene;
        scene.allocate = allocate;
        // Start again
        scene.left = NaN;
        scene.width = 0;
        scene.height = 0;
        scene.codes = new Uint16Array(0);
        scene.excluded = null;
        scene.forgetState();
    }

    /**
     * Get what is needed to answer questions about a drawable, even after it moves.
     * @param {Drawable} drawable The last question was about it.
     * @returns {{shape: Shape, scene: Scene, maxArea: number, isClamped: boolean}|null} null if that isn't possible.
     * maxArea is for how many pixels it's allowed to do that. If isClamped is false, bounds can be outside of the stage,
     * and then only isTouchingColor() knows the answer.
     */
    getState (drawable) {
        const renderer = this._renderer;
        const shape = getShape(drawable);
        if (
            !drawable.skin || !isUsual(drawable) ||
            !shape.hasTexture || shape.textureVersion !== drawable.shapeVersion ||
            !shape.isPrepared() || !shape.isSimple || shape.silhouetteVersion !== drawable.skin._silhouette.version
        ) return null;
        const scene = this._scene;
        // Another question would need to look at the pen layer again.
        if (scene.isOnlyArea) return null;
        scene.update(drawable);
        if (!scene.isUsual()) return null;
        const maxPixels = renderer._getMaxPixelsForCPU();
        return {
            shape,
            scene,
            maxArea: Math.floor((maxPixels - 1) / (scene.drawables.length + 1)),
            isClamped: !renderer.offscreenTouching
        };
    }

    /**
     * Get what is needed to answer more questions about whether a drawable is touching the same others, even after it
     * moves.
     * @param {Drawable} drawable The last question was about it, and called isTouchingDrawables().
     * @returns {{shape: Shape, mask: Mask}|null} null if that isn't possible
     */
    getMaskState (drawable) {
        const shape = getShape(drawable);
        if (
            this._lastMask === null || this._maskDrawable !== drawable ||
            !shape.isPrepared() || !shape.isSimple || shape.silhouetteVersion !== drawable.skin._silhouette.version
        ) return null;
        return {shape, mask: this._lastMask};
    }

    /**
     * Same as Drawable#getFastBounds
     * @param {Drawable} drawable
     * @returns {Rectangle} A new one
     */
    getBounds (drawable) {
        this._startQuestion();
        if (!isUsual(drawable)) return drawable.getFastBounds();
        const shape = getShape(drawable);
        shape.updateMatrix();
        const result = new Rectangle();
        shape.getBounds(result);
        return result;
    }

    /**
     * Same as RenderWebGL#_isTouchingDrawablesSlow
     * @param {number} drawableID
     * @param {Array<number>} candidateIDs
     * @returns {boolean|null} null if only the slow function knows
     */
    isTouchingDrawables (drawableID, candidateIDs) {
        const renderer = this._renderer;
        const all = renderer._allDrawables;
        const drawable = all[drawableID];
        this._lastMask = null;
        if (!drawable._visible) return false;
        this._startQuestion();
        if (drawable.skin && !isUsual(drawable)) return null;
        const shape = this._getOwnShape(drawable);
        if (shape === null) return false;
        if (canChangeSilhouette(drawable)) return null;

        const others = this._otherShapes;
        const own = this._ownBounds;
        const group = this._group;
        let groupSize = 0;
        let count = 0;
        let left = Infinity;
        let right = -Infinity;
        let bottom = Infinity;
        let top = -Infinity;
        for (let i = candidateIDs.length - 1; i >= 0; i--) {
            const candidate = all[candidateIDs[i]];
            if (!candidate._visible || candidate === drawable) continue;
            if (candidate.touchingVersion !== candidate.stateVersion) updateCandidate(candidate);
            const kind = candidate.touchingKind;
            if (kind === KIND_IGNORED) continue;
            if (kind === KIND_UNKNOWN || !isUsual(candidate)) return null;
            const bounds = candidate.touchingBounds;
            if (!renderer.allowPrivateSkinAccess && candidate.skin.private) continue;
            // Only this gets the pixels of new lines.
            if (candidate.skin instanceof PenSkin) prepareCandidate(candidate);
            group[groupSize++] = candidate;
            if (own.intersects(bounds)) {
                left = Math.min(left, Math.max(own.left, bounds.left));
                right = Math.max(right, Math.min(own.right, bounds.right));
                bottom = Math.min(bottom, Math.max(own.bottom, bounds.bottom));
                top = Math.max(top, Math.min(own.top, bounds.top));
                others[count++] = getShape(candidate);
            }
        }
        if (count === 0) return false;
        group.length = groupSize;
        for (let i = 0; i < count; i++) others[i].prepare();
        shape.prepare();

        // Checking whether anything in the group changed takes longer than looking at a few pixels.
        const isLarge = (right - left + 1) * (top - bottom + 1) > group.length;
        const mask = isLarge ? this._getMask(group) : null;
        const canRemember = mask !== null && mask.use(left, right, bottom, top);
        if (canRemember) {
            this._maskDrawable = drawable;
            this._lastMask = mask;
        }
        for (let y = bottom; y <= top; y++) {
            const start = canRemember ? ((y - mask.bottom) * mask.width) - mask.left : 0;
            for (let x = left; x <= right; x++) {
                let found = canRemember ? mask.pixels[start + x] : AMBIGUOUS_MASK;
                if (found === EMPTY) continue;
                if (!shape.isTouching(x, y)) continue;
                if (found === UNKNOWN) {
                    found = mask.look(x, y);
                    mask.pixels[start + x] = found;
                }
                if (found === FULL) return true;
                if (found === AMBIGUOUS_MASK) {
                    for (let i = 0; i < count; i++) if (others[i].isTouching(x, y)) return true;
                }
            }
        }
        return false;
    }

    /**
     * @param {Drawable[]} group updateCandidate() was called for these.
     * @returns {Mask}
     */
    _getMask (group) {
        let oldest = null;
        for (const mask of this._masks) {
            if (mask.isFor(group)) {
                mask.lastUse = ++this._uses;
                mask.update(this._renderer, group);
                return mask;
            }
            if (oldest === null || mask.lastUse < oldest.lastUse) oldest = mask;
        }
        if (this._masks.length < MAX_MASKS) {
            oldest = new Mask();
            this._masks.push(oldest);
        }
        oldest.lastUse = ++this._uses;
        oldest.update(this._renderer, group);
        return oldest;
    }
}

/** See isUsual() */
TouchingQueries.checks = 0;
TouchingQueries.isUsual = hasUsualMethods;
TouchingQueries.SHAPE_EFFECTS = SHAPE_EFFECTS;

module.exports = TouchingQueries;
