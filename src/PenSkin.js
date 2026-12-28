const twgl = require('twgl.js');

const RenderConstants = require('./RenderConstants');
const BitmapSkin = require('./BitmapSkin');
const Skin = require('./Skin');
const SpriteBatcher = require('./SpriteBatcher');
const SVGSkin = require('./SVGSkin');

const ShaderManager = require('./ShaderManager');
const StampBuffer = require('./StampBuffer');
const saveWebGLState = require('./util/webgl-state');

/**
 * Attributes to use when drawing with the pen
 * @typedef {object} PenSkin#PenAttributes
 * @property {number} [diameter] - The size (diameter) of the pen.
 * @property {Array<number>} [color4f] - The pen color as an array of [r,g,b,a], each component in the range [0,1].
 */

/**
 * The pen attributes to use when unspecified.
 * @type {PenSkin#PenAttributes}
 * @memberof PenSkin
 * @private
 * @const
 */
const DefaultPenAttributes = {
    color4f: [0, 0, 1, 1],
    diameter: 1
};

const PEN_ATTRIBUTE_BUFFER_SIZE = 163800;
const PEN_ATTRIBUTE_STRIDE = 10;
const PEN_ATTRIBUTE_STRIDE_BYTES = PEN_ATTRIBUTE_STRIDE * 4;

/** Maximum number of stamps that wait to be drawn together. */
const MAX_STAMPS = 4096;
const STAMP_WORDS = StampBuffer.STAMP_BYTES / 4;

/** After this many lines since the last question about colors, stop finding out where they are. */
const MAX_TRACKED_LINES = 2000;

/** Size of the squares in {@link PenSkin#updateSilhouetteArea}, in Scratch units */
const SQUARE_SIZE = 16;

class PenSkin extends Skin {
    /**
     * Create a Skin which implements a Scratch pen layer.
     * @param {int} id - The unique ID for this Skin.
     * @param {RenderWebGL} renderer - The renderer which will use this Skin.
     * @extends Skin
     * @listens RenderWebGL#event:NativeSizeChanged
     */
    constructor (id, renderer) {
        super(id, renderer);

        /** @type {Array<number>} */
        this._size = null;

        /**
         * The framebuffer to draw on this skin.
         * @type {module:twgl.FramebufferInfo}
         */
        this.framebufferInfo = null;

        /**
         * The lines and stamps that drew the entire content of the layer. If a project clears it and draws the same
         * again in the next frame, there is nothing to do.
         */
        this._layer = {
            /** false if the content is not known. */
            isValid: false,
            lines: new Int32Array(0),
            lineCount: 0,
            stamps: new Int32Array(0),
            stampCount: 0,
            /** RenderWebGL#_stampedSkinChanges from when it was drawn. */
            skinChanges: 0
        };

        /**
         * true if the layer has to be cleared before drawing the lines and stamps that are waiting.
         * @type {boolean}
         */
        this._clearIsWaiting = false;

        /** true if something else might draw on the framebuffer. */
        this._isFramebufferShared = false;

        /** @type {boolean} */
        this._silhouetteDirty = false;

        /**
         * true if everything that was drawn since the last time that the silhouette was up to date is in _squares, or if
         * _silhouetteDirty is true.
         */
        this._isTrackingLines = false;
        this._trackedLines = 0;

        /** For each square of the layer: 1 if the silhouette could be outdated there because of lines */
        this._squares = new Uint8Array(0);
        this._squareSize = 0;
        this._squareColumns = 0;
        this._squareRows = 0;

        /** true if something is in _squares */
        this.hasOutdatedSquares = false;

        /**
         * What the last updateSilhouetteArea() that didn't update everything changed. from and to are the versions of
         * the silhouette before and after that, and the rectangle is in Scratch units.
         */
        this.silhouetteChange = {from: -1, to: -1, left: 0, right: 0, bottom: 0, top: 0};

        /** @type {Uint8Array} */
        this._silhouettePixels = null;

        /** @type {ImageData} */
        this._silhouetteImageData = null;

        /** @type {object} */
        this._lineOnBufferDrawRegionId = {
            enter: () => this._enterDrawLineOnBuffer(),
            exit: () => this._exitDrawLineOnBuffer()
        };

        /** @type {object} */
        this._usePenBufferDrawRegionId = {
            enter: () => this._enterUsePenBuffer(),
            exit: () => {}
        };

        /** @type {WebGLRenderingContext} */
        const gl = this._renderer.gl;

        // tw: renderQuality attribute
        this.renderQuality = 1;

        // tw: keep track of native size
        this._nativeSize = renderer.getNativeSize();

        const NO_EFFECTS = 0;
        /** @type {twgl.ProgramInfo} */
        this._lineShader = this._renderer._shaderManager.getShader(ShaderManager.DRAW_MODE.line, NO_EFFECTS);

        /**
         * Stamps that haven't been drawn yet. Created by the first stamp.
         * @type {StampBuffer|null}
         */
        this._stamps = null;

        /**
         * Projection matrix for drawing all stamps with the same viewport.
         * @type {module:twgl/m4.Mat4}
         */
        this._stampProjection = twgl.m4.identity();

        /** To find out if something replaced it. */
        this._originalLineRegionExit = this._lineOnBufferDrawRegionId.exit;

        // Draw region used to preserve texture when resizing
        this._drawTextureShader = this._renderer._shaderManager.getShader(ShaderManager.DRAW_MODE.default, NO_EFFECTS);
        /** @type {object} */
        this._drawTextureRegionId = {
            enter: () => this._enterDrawTexture(),
            exit: () => {}
        };

        this.a_position_glbuffer = gl.createBuffer();
        this.a_position_loc = gl.getAttribLocation(this._lineShader.program, 'a_position');

        this.a_lineColor_loc = gl.getAttribLocation(this._lineShader.program, 'a_lineColor');
        this.a_lineThicknessAndLength_loc = gl.getAttribLocation(this._lineShader.program, 'a_lineThicknessAndLength');
        this.a_penPoints_loc = gl.getAttribLocation(this._lineShader.program, 'a_penPoints');

        this.attribute_glbuffer = gl.createBuffer();
        this.attribute_index = 0;
        this.attribute_data = new Float32Array(PEN_ATTRIBUTE_BUFFER_SIZE);
        /** The same memory as attribute_data. */
        this._attributeInts = new Int32Array(this.attribute_data.buffer);
        /** true if _setUpLineShader() was called and nothing changed the WebGL state since then. */
        this._isLineShaderReady = false;

        if (gl.drawArraysInstanced) {
            // WebGL2 has native instanced rendering
            this.instancedRendering = true;
            this.glDrawArraysInstanced = gl.drawArraysInstanced.bind(gl);
            this.glVertexAttribDivisor = gl.vertexAttribDivisor.bind(gl);
        } else {
            // WebGL1 may have instanced rendering through the ANGLE_instanced_arrays extension
            const instancedArraysExtension = gl.getExtension('ANGLE_instanced_arrays');
            if (instancedArraysExtension) {
                this.instancedRendering = true;
                this.glDrawArraysInstanced = instancedArraysExtension.drawArraysInstancedANGLE.bind(
                    instancedArraysExtension
                );
                this.glVertexAttribDivisor = instancedArraysExtension.vertexAttribDivisorANGLE.bind(
                    instancedArraysExtension
                );
            } else {
                // Inefficient but still supported
                this.instancedRendering = false;
            }
        }

        if (this.instancedRendering) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.a_position_glbuffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
                1, 0,
                0, 0,
                1, 1,
                0, 1
            ]), gl.STATIC_DRAW);
        } else {
            const positionBuffer = new Float32Array(PEN_ATTRIBUTE_BUFFER_SIZE / PEN_ATTRIBUTE_STRIDE * 2);
            for (let i = 0; i < positionBuffer.length; i += 12) {
                positionBuffer[i + 0] = 1;
                positionBuffer[i + 1] = 0;
                positionBuffer[i + 2] = 0;
                positionBuffer[i + 3] = 0;
                positionBuffer[i + 4] = 1;
                positionBuffer[i + 5] = 1;
                positionBuffer[i + 6] = 1;
                positionBuffer[i + 7] = 1;
                positionBuffer[i + 8] = 0;
                positionBuffer[i + 9] = 0;
                positionBuffer[i + 10] = 0;
                positionBuffer[i + 11] = 1;
            }
            gl.bindBuffer(gl.ARRAY_BUFFER, this.a_position_glbuffer);
            gl.bufferData(gl.ARRAY_BUFFER, positionBuffer, gl.STATIC_DRAW);
        }

        this.onNativeSizeChanged = this.onNativeSizeChanged.bind(this);
        this._renderer.on(RenderConstants.Events.NativeSizeChanged, this.onNativeSizeChanged);

        this._setCanvasSize(renderer.getNativeSize());
    }

    /**
     * Dispose of this object. Do not use it after calling this method.
     */
    dispose () {
        this._renderer.removeListener(RenderConstants.Events.NativeSizeChanged, this.onNativeSizeChanged);
        this._renderer.gl.deleteTexture(this._texture);
        this._texture = null;
        super.dispose();
    }

    /**
     * Extensions use this name to draw on the layer.
     * @type {module:twgl.FramebufferInfo}
     */
    get _framebuffer () {
        if (!this._isFramebufferShared) {
            // They might draw on it or read it at any time without telling us. From now on, nothing waits anymore.
            this._isFramebufferShared = true;
            this.onForeignUse();
        }
        return this.framebufferInfo;
    }

    /**
     * @return {Array<number>} the "native" size, in texels, of this skin. [width, height]
     */
    get size () {
        // tw: use native size for Drawable positioning logic
        return this._nativeSize;
    }

    useNearest (scale) {
        // Use nearest-neighbor interpolation when scaling up the pen skin-- this matches Scratch 2.0.
        // When scaling it down, use linear interpolation to avoid giving pen lines a "dashed" appearance.
        return Math.max(scale[0], scale[1]) >= 100;
    }

    /**
     * @param {Array<number>} scale The X and Y scaling factors to be used, as percentages of this skin's "native" size.
     * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given size.
     */
    getTexture (scale) {
        this._drawWaiting();
        return this._texture;
    }

    /**
     * Clear the pen layer.
     */
    clear () {
        // Nobody will see what hasn't been drawn yet.
        this._discardWaiting();

        if (this._canWait()) {
            // The next blocks often draw the same as what is already there, so wait for them.
            this._renderer.enterDrawRegion(this._lineOnBufferDrawRegionId);
            this._clearIsWaiting = true;
            return;
        }

        this._renderer.enterDrawRegion(this._usePenBufferDrawRegionId);
        this._clearLayer();
    }

    /**
     * Clear the current framebuffer, which has to be the one of this skin.
     */
    _clearLayer () {

        /* Reset framebuffer to transparent black */
        const gl = this._renderer.gl;
        gl.clearColor(0, 0, 0, 0);
        this._renderer.isDrawing = true;
        gl.clear(gl.COLOR_BUFFER_BIT);
        this._renderer.isDrawing = false;
        this.markLayerChanged();
    }

    /**
     * Call this after drawing on the layer.
     */
    markLayerChanged () {
        this._silhouetteDirty = true;
        this._linesWereDrawn();
    }

    /**
     * Call this after drawing only lines that _trackLines() was called for.
     */
    _linesWereDrawn () {
        this._layer.isValid = false;
        // If something else can draw on the layer, it doesn't have to say where.
        if (!this._isTrackingLines || !this._canWait()) this._silhouetteDirty = true;
        this._renderer.penLayerChanged = true;
        // Can already be set, but not if nothing told the renderer about this.
        this._renderer._setPenDirty();
    }

    /**
     * Draw a point on the pen layer.
     * @param {PenAttributes} penAttributes - how the point should be drawn.
     * @param {number} x - the X coordinate of the point to draw.
     * @param {number} y - the Y coordinate of the point to draw.
     */
    drawPoint (penAttributes, x, y) {
        this.drawLine(penAttributes, x, y, x, y);
    }

    /**
     * Draw a line on the pen layer.
     * @param {PenAttributes} penAttributes - how the line should be drawn.
     * @param {number} x0 - the X coordinate of the beginning of the line.
     * @param {number} y0 - the Y coordinate of the beginning of the line.
     * @param {number} x1 - the X coordinate of the end of the line.
     * @param {number} y1 - the Y coordinate of the end of the line.
     */
    drawLine (penAttributes, x0, y0, x1, y1) {
        this._renderer.enterDrawRegion(this._lineOnBufferDrawRegionId);

        const iters = this.instancedRendering ? 1 : 6;

        // For some reason, looking up the size of a buffer through .length can be slow,
        // so use a constant instead.
        if (this.attribute_index + (PEN_ATTRIBUTE_STRIDE * iters) > PEN_ATTRIBUTE_BUFFER_SIZE) {
            this._flushLines();
        }

        // For compatibility with Scratch 2.0, offset pen lines of width 1 and 3 so they're pixel-aligned.
        // See https://github.com/LLK/scratch-render/pull/314
        const diameter = penAttributes.diameter || DefaultPenAttributes.diameter;
        const offset = (diameter === 1 || diameter === 3) ? 0.5 : 0;

        const penColor = penAttributes.color4f || DefaultPenAttributes.color4f;
        const alpha = penColor[3];

        // tw: apply renderQuality
        // Some extensions pass coordinates as strings, so the offset must be added before multiplying.
        const quality = this.renderQuality;
        x0 = (x0 + offset) * quality;
        y0 = (y0 + offset) * quality;
        x1 = (x1 + offset) * quality;
        y1 = (y1 + offset) * quality;

        // Fun fact: Doing this calculation in the shader has the potential to overflow the floating-point range.
        // 'mediump' precision is only required to have a range up to 2^14 (16384), so any lines longer than 2^7 (128)
        // can overflow that, because you're squaring the operands, and they could end up as "infinity".
        // Even GLSL's `length` function won't save us here:
        // https://asawicki.info/news_1596_watch_out_for_reduced_precision_normalizelength_in_opengl_es
        const lineDiffX = x1 - x0;
        const lineDiffY = y1 - y0;
        const lineLength = Math.sqrt((lineDiffX * lineDiffX) + (lineDiffY * lineDiffY));

        // Only read and write attribute_index once because doing it for every value is slow.
        const data = this.attribute_data;
        const index = this.attribute_index;
        // Pen color sent to the GPU is pre-multiplied by transparency
        data[index] = penColor[0] * alpha;
        data[index + 1] = penColor[1] * alpha;
        data[index + 2] = penColor[2] * alpha;
        data[index + 3] = alpha;

        data[index + 4] = diameter * quality;
        data[index + 5] = lineLength;

        data[index + 6] = x0;
        data[index + 7] = -y0;
        data[index + 8] = lineDiffX;
        data[index + 9] = -lineDiffY;
        if (this._isTrackingLines) this._trackLines(data, index, index + PEN_ATTRIBUTE_STRIDE);

        if (iters === 1) {
            this.attribute_index = index + PEN_ATTRIBUTE_STRIDE;
        } else {
            this._repeatLine(index);
        }
    }

    /**
     * Draw lines that somebody else already converted to the format of attribute_data.
     * This does exactly the same as calling drawLine for each of them.
     * @param {Float32Array} lines - buffer with lines.
     * @param {number} start - index where the first line starts.
     * @param {number} end - index where the last line ends.
     */
    drawLines (lines, start, end) {
        this._renderer.enterDrawRegion(this._lineOnBufferDrawRegionId);
        if (this._isTrackingLines) this._trackLines(lines, start, end);

        if (this.instancedRendering) {
            while (start < end) {
                if (this.attribute_index + PEN_ATTRIBUTE_STRIDE > PEN_ATTRIBUTE_BUFFER_SIZE) {
                    this._flushLines();
                }
                const index = this.attribute_index;
                const count = Math.min(end - start, PEN_ATTRIBUTE_BUFFER_SIZE - index);
                const data = this.attribute_data;
                if (count <= PEN_ATTRIBUTE_STRIDE * 8) {
                    // Making a view is slower than copying a few numbers.
                    for (let i = 0; i < count; i++) data[index + i] = lines[start + i];
                } else {
                    data.set(lines.subarray(start, start + count), index);
                }
                this.attribute_index = index + count;
                start += count;
            }
        } else {
            for (; start < end; start += PEN_ATTRIBUTE_STRIDE) {
                if (this.attribute_index + (PEN_ATTRIBUTE_STRIDE * 6) > PEN_ATTRIBUTE_BUFFER_SIZE) {
                    this._flushLines();
                }
                const index = this.attribute_index;
                for (let i = 0; i < PEN_ATTRIBUTE_STRIDE; i++) this.attribute_data[index + i] = lines[start + i];
                this._repeatLine(index);
            }
        }
    }

    /**
     * Fallback path when no instanced rendering to copy line data.
     * @param {number} index - where the first copy starts in attribute_data.
     */
    _repeatLine (index) {
        const data = this.attribute_data;
        const end = index + (PEN_ATTRIBUTE_STRIDE * 6);
        for (let i = index + PEN_ATTRIBUTE_STRIDE; i < end; i++) {
            data[i] = data[i - PEN_ATTRIBUTE_STRIDE];
        }
        this.attribute_index = end;
    }

    /**
     * Check whether a drawable can be stamped with {@link addStamp}. If not, it has to be drawn right away.
     * Several extensions change how things are drawn by replacing internal functions. We don't want to break them.
     * @param {Drawable} drawable - the drawable to stamp.
     * @returns {boolean} true if the result will be the same.
     */
    canBatchStamp (drawable) {
        const skin = drawable.skin;
        return (
            this._canWait() &&
            (drawable.enabledEffects & ~StampBuffer.BATCHED_EFFECTS) === 0 &&
            this._renderer.canBatchDrawable(drawable) &&
            // Other skins might change without telling the renderer before that.
            (skin.getTexture === originalSVGTexture || skin.getTexture === originalBitmapTexture)
        );
    }

    /**
     * @returns {boolean} true if stamps and clearing can wait until something needs the layer.
     */
    _canWait () {
        return (
            this._renderer.canUseSpriteBatcher &&
            !this._isFramebufferShared &&
            !this._renderer.hasForeignDrawCalls &&
            this._flushLines === originalFlushLines &&
            this._lineOnBufferDrawRegionId.exit === this._originalLineRegionExit
        );
    }

    /**
     * @returns {boolean} true if there is anything waiting that is drawn immediately without {@link _canWait}.
     */
    _isWaiting () {
        return this._clearIsWaiting || (this._stamps !== null && this._stamps.count !== 0);
    }

    /**
     * Called before something else uses our WebGL context in a way that could need this layer. If anything is waiting,
     * this draws it without changing the state that was set up for whatever happens next.
     */
    onForeignUse () {
        if (this._renderer._regionId !== this._lineOnBufferDrawRegionId || !this._isWaiting()) {
            return;
        }
        // It will probably happen again, and this is slow.
        this._renderer.hasForeignDrawCalls = true;

        const batcher = this._renderer.spriteBatcher;
        const restore = saveWebGLState(this._renderer.gl, SpriteBatcher.MAX_UNITS);
        batcher.canDrawLongLineRuns = false;
        this._flushAll(false);
        batcher.canDrawLongLineRuns = true;
        restore();
    }

    /**
     * Something else might have drawn on this layer.
     */
    forgetContent () {
        this._layer.isValid = false;
    }

    /**
     * Stamp a drawable. It will be drawn later together with others. Leaving the draw region draws it.
     * @param {Drawable} drawable - the drawable to stamp the way it looks right now. See {@link canBatchStamp}.
     * @param {Array<number>|null} clip - see {@link StampBuffer#add}.
     */
    addStamp (drawable, clip) {
        // Lines and stamps wait in the same region, so that they can be drawn in the correct order.
        this._renderer.enterDrawRegion(this._lineOnBufferDrawRegionId);

        this._createStampBuffer();
        if (this._stamps.count === MAX_STAMPS) {
            this._flushAll(false);
        }

        drawable.skin._stampGeneration = this._renderer._stampGeneration;

        this._stamps.add(drawable, this.attribute_index, clip);
    }

    /**
     * Add lines and stamps that somebody else already converted, in the correct order. The same as calling drawLine and
     * {@link addStamp} for each of them.
     * @param {Float32Array} lines - see {@link drawLines}.
     * @param {number} start - index where the first line starts.
     * @param {number} end - index where the last line ends.
     * @param {Int32Array} stamps - records from StampBuffer. LINES_BEFORE is how much of the lines above is drawn before.
     * @param {number} firstWord - index where the first record starts.
     * @param {number} count - number of stamps.
     */
    drawLinesAndStamps (lines, start, end, stamps, firstWord, count) {
        const {SKIN, LINES_BEFORE} = StampBuffer.FIELDS;
        const skins = this._renderer._allSkins;
        this._renderer.enterDrawRegion(this._lineOnBufferDrawRegionId);
        this._createStampBuffer();
        const waiting = this._stamps;

        let lineIndex = start;
        let word = firstWord;
        const lastWord = firstWord + (count * STAMP_WORDS);
        while (word < lastWord) {
            const linesBefore = stamps[word + LINES_BEFORE];
            if (start + linesBefore !== lineIndex) {
                this.drawLines(lines, lineIndex, start + linesBefore);
                lineIndex = start + linesBefore;
            }
            if (waiting.count === MAX_STAMPS) {
                this._flushAll(false);
            }

            // Copy all stamps until the next line.
            const limit = Math.min(lastWord, word + ((MAX_STAMPS - waiting.count) * STAMP_WORDS));
            let runEnd = word + STAMP_WORDS;
            while (runEnd < limit && stamps[runEnd + LINES_BEFORE] === linesBefore) runEnd += STAMP_WORDS;
            const {i32} = waiting;
            const difference = (waiting.count * STAMP_WORDS) - word;
            if (runEnd - word <= STAMP_WORDS * 2) {
                // Making a view is slower than copying a few numbers.
                for (let i = word; i < runEnd; i++) i32[i + difference] = stamps[i];
            } else {
                i32.set(stamps.subarray(word, runEnd), word + difference);
            }
            const generation = this._renderer._stampGeneration;
            for (; word < runEnd; word += STAMP_WORDS) {
                i32[word + difference + LINES_BEFORE] = this.attribute_index;
                skins[stamps[word + SKIN]]._stampGeneration = generation;
                waiting.count++;
            }
        }
        this.drawLines(lines, lineIndex, end);
    }

    _createStampBuffer () {
        if (this._stamps === null) {
            this._stamps = new StampBuffer(new ArrayBuffer(MAX_STAMPS * StampBuffer.STAMP_BYTES), 0, MAX_STAMPS);
        }
    }

    /**
     * Forget the lines and stamps that haven't been drawn yet.
     */
    _discardWaiting () {
        this.attribute_index = 0;
        if (this._stamps !== null && this._stamps.count !== 0) {
            this._stamps.count = 0;
            // Skins with an older number aren't in the buffer anymore.
            this._renderer._stampGeneration++;
        }
    }

    /**
     * Do everything that is waiting.
     * @param {boolean} isComplete - false if more lines and stamps will follow before anything uses the layer.
     */
    _flushAll (isComplete) {
        if (this._clearIsWaiting) {
            this._clearIsWaiting = false;
            if (isComplete && this._isSameAsLayer()) {
                this._discardWaiting();
                return;
            }
            twgl.bindFramebufferInfo(this._renderer.gl, this.framebufferInfo);
            this._clearLayer();
            if (isComplete) {
                this._rememberLayer();
                this._drawAll();
                this._layer.isValid = true;
                return;
            }
        }
        this._drawAll();
    }

    /**
     * @returns {boolean} true if clearing the layer and drawing everything that is waiting would change nothing.
     */
    _isSameAsLayer () {
        const layer = this._layer;
        const stampCount = this._stamps === null ? 0 : this._stamps.count;
        if (
            !layer.isValid ||
            layer.lineCount !== this.attribute_index ||
            layer.stampCount !== stampCount ||
            (stampCount !== 0 && layer.skinChanges !== this._renderer._stampedSkinChanges)
        ) {
            return false;
        }
        // Integers are quicker to compare, and are the same if NaN is.
        const isSame = (a, b, length) => {
            for (let i = 0; i < length; i++) {
                if (a[i] !== b[i]) return false;
            }
            return true;
        };
        return (
            isSame(this._attributeInts, layer.lines, layer.lineCount) &&
            (stampCount === 0 || isSame(this._stamps.i32, layer.stamps, stampCount * StampBuffer.STAMP_BYTES / 4))
        );
    }

    /**
     * Remember the lines and stamps that are waiting for {@link _isSameAsLayer}. Call this if the layer is empty.
     */
    _rememberLayer () {
        const copy = (from, length, to) => {
            if (to.length < length) {
                to = new Int32Array(Math.min(length * 2, from.length));
            }
            to.set(from.subarray(0, length));
            return to;
        };
        const layer = this._layer;
        layer.lineCount = this.attribute_index;
        layer.lines = copy(this._attributeInts, layer.lineCount, layer.lines);
        layer.stampCount = this._stamps === null ? 0 : this._stamps.count;
        if (layer.stampCount !== 0) {
            layer.stamps = copy(this._stamps.i32, layer.stampCount * StampBuffer.STAMP_BYTES / 4, layer.stamps);
        }
        layer.skinChanges = this._renderer._stampedSkinChanges;
    }

    /**
     * Draw all lines and stamps that are waiting.
     */
    _drawAll () {
        const hasStamps = this._stamps !== null && this._stamps.count !== 0;
        if (hasStamps || !this._renderer.spriteBatcher.canDrawLongLineRuns) {
            this._createStampBuffer();
            this._flushStamps();
        } else if (this.attribute_index !== 0) {
            this._drawOnlyLines();
        }
    }

    /**
     * Draw all stamps and lines that are waiting, in order.
     */
    _flushStamps () {
        const gl = this._renderer.gl;
        const batcher = this._renderer.spriteBatcher;
        const stamps = this._stamps;
        const [stageWidth, stageHeight] = this._nativeSize;
        const [width, height] = this._size;
        const quality = this.renderQuality;

        // Skins can create textures here, so do it before setting up any state.
        // Without high quality pen, one Scratch unit is one pixel. The middle of the stage is always where
        // RenderWebGL#penStamp has it, which matters if the size of the layer had to be rounded.
        const projection = this._stampProjection;
        projection[0] = 2 * quality / width;
        projection[5] = -2 * quality / height;
        projection[12] = (2 * Math.floor(stageWidth * 0.5 * quality) / width) - 1;
        projection[13] = (2 * Math.floor(stageHeight * 0.5 * quality) / height) - 1;

        let uploadedLines = false;
        const drawLines = (start, end) => {
            this._setUpLineShader();
            if (!uploadedLines) {
                this._uploadLines(this.attribute_index);
                uploadedLines = true;
            }
            this._drawUploadedLines(start, end);
        };
        const flush = () => {
            twgl.bindFramebufferInfo(gl, this.framebufferInfo);
            this._renderer.isDrawing = true;
            batcher.draw(projection, this._size, drawLines);
            this._renderer.isDrawing = false;
        };

        const onlyLines = stamps.count === 0;
        batcher.addStamps(
            stamps,
            this.attribute_data,
            this.attribute_index,
            this._renderer._allSkins,
            stageWidth,
            stageHeight,
            quality,
            flush
        );
        flush();

        // This is still the current region, but the state isn't the one for lines anymore.
        this._isLineShaderReady = false;
        this._discardWaiting();
        if (onlyLines) {
            this._linesWereDrawn();
        } else {
            this.markLayerChanged();
        }
    }

    /**
     * Prepare to draw lines in the _lineOnBufferDrawRegionId region.
     */
    _enterDrawLineOnBuffer () {
        // Extensions can rely on pen blocks doing this. The rest can wait until there is something to draw.
        twgl.bindFramebufferInfo(this._renderer.gl, this.framebufferInfo);
        this._isLineShaderReady = false;
        this.attribute_index = 0;
    }

    /**
     * Set the parts of the WebGL state that are the same for all lines, except the framebuffer.
     */
    _setUpLineShader () {
        const gl = this._renderer.gl;

        gl.viewport(0, 0, this._size[0], this._size[1]);

        const currentShader = this._lineShader;
        gl.useProgram(currentShader.program);

        const uniforms = {
            u_skin: this._texture,
            u_stageSize: this._size
        };

        twgl.setUniforms(currentShader, uniforms);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.a_position_glbuffer);
        gl.enableVertexAttribArray(this.a_position_loc);
        gl.vertexAttribPointer(this.a_position_loc, 2, gl.FLOAT, false, 2 * 4, 0);
    }

    /**
     * Finish drawing lines in the _lineOnBufferDrawRegionId region.
     */
    _exitDrawLineOnBuffer () {
        // tw: flush when exiting pen rendering
        if (this._isWaiting()) {
            this._flushAll(true);
        } else if (this.attribute_index) {
            this._flushLines();
        }
    }

    /**
     * Prepare to do things with this PenSkin's framebuffer
     */
    _enterUsePenBuffer () {
        twgl.bindFramebufferInfo(this._renderer.gl, this.framebufferInfo);
    }

    // tw: draw region used to preserve texture when resizing
    _enterDrawTexture () {
        this._enterUsePenBuffer();
        const gl = this._renderer.gl;
        gl.viewport(0, 0, this._size[0], this._size[1]);
        gl.useProgram(this._drawTextureShader.program);
        twgl.setBuffersAndAttributes(gl, this._drawTextureShader, this._renderer._bufferInfo);
    }

    _drawPenTexture (texture) {
        this._renderer.enterDrawRegion(this._drawTextureRegionId);
        const gl = this._renderer.gl;
        const width = this._size[0];
        const height = this._size[1];

        const uniforms = {
            u_skin: texture,
            u_projectionMatrix: twgl.m4.ortho(
                width / 2,
                width / -2,
                height / -2,
                height / 2,
                -1,
                1,
                twgl.m4.identity()
            ),
            u_modelMatrix: twgl.m4.scaling(twgl.v3.create(
                width,
                height,
                0
            ), twgl.m4.identity())
        };

        twgl.setTextureParameters(gl, texture, {
            // Always use NEAREST because this most closely matches Scratch behavior
            minMag: gl.NEAREST
        });
        twgl.setUniforms(this._drawTextureShader, uniforms);
        this._renderer._drawQuad();
    }

    /**
     * Draw all lines that are waiting, and everything that has to be drawn before them. Extensions can replace this.
     */
    _flushLines () {
        if (this._isWaiting()) {
            this._flushAll(false);
        } else {
            this._drawOnlyLines();
        }
    }

    /**
     * Draw all lines that are waiting. There must not be any stamps.
     */
    _drawOnlyLines () {
        if (!this._isLineShaderReady) {
            twgl.bindFramebufferInfo(this._renderer.gl, this.framebufferInfo);
            this._setUpLineShader();
            this._isLineShaderReady = true;
        }
        this._uploadLines(this.attribute_index);
        this._renderer.isDrawing = true;
        this._drawUploadedLines(0, this.attribute_index);
        this._renderer.isDrawing = false;

        this.attribute_index = 0;
        this._linesWereDrawn();
    }

    /**
     * Copy lines to the GPU.
     * @param {number} length - Number of floats to copy from attribute_data.
     */
    _uploadLines (length) {
        /** @type {WebGLRenderingContext} */
        const gl = this._renderer.gl;

        gl.bindBuffer(gl.ARRAY_BUFFER, this.attribute_glbuffer);
        // It might seem temping to use subData. Don't fall for it. subData tries to reuse the same memory
        // rather than allocating a new buffer. Again, that might sound like a good idea but it's a trap.
        // If that memory is still being used - which is common for projects that rapidly switch between
        // pen lines and stamps - then reuse cripples performance because it can force a synchronization.
        gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array(this.attribute_data.buffer, 0, length),
            gl.STREAM_DRAW
        );
    }

    /**
     * Draw some of the lines from the last _uploadLines(). Needs the state of _setUpLineShader().
     * @param {number} start - Index of the first float.
     * @param {number} end - Index after the last float.
     */
    _drawUploadedLines (start, end) {
        /** @type {WebGLRenderingContext} */
        const gl = this._renderer.gl;
        const offset = start * 4;

        gl.bindBuffer(gl.ARRAY_BUFFER, this.attribute_glbuffer);

        gl.enableVertexAttribArray(this.a_lineColor_loc);
        gl.vertexAttribPointer(
            this.a_lineColor_loc,
            4, gl.FLOAT, false,
            PEN_ATTRIBUTE_STRIDE_BYTES, offset
        );

        gl.enableVertexAttribArray(this.a_lineThicknessAndLength_loc);
        gl.vertexAttribPointer(
            this.a_lineThicknessAndLength_loc,
            2, gl.FLOAT, false,
            PEN_ATTRIBUTE_STRIDE_BYTES, offset + (4 * 4)
        );

        gl.enableVertexAttribArray(this.a_penPoints_loc);
        gl.vertexAttribPointer(
            this.a_penPoints_loc,
            4, gl.FLOAT, false,
            PEN_ATTRIBUTE_STRIDE_BYTES, offset + (6 * 4)
        );

        if (this.instancedRendering) {
            this.glVertexAttribDivisor(this.a_lineColor_loc, 1);
            this.glVertexAttribDivisor(this.a_lineThicknessAndLength_loc, 1);
            this.glVertexAttribDivisor(this.a_penPoints_loc, 1);

            this.glDrawArraysInstanced(
                gl.TRIANGLE_STRIP,
                0, 4,
                (end - start) / PEN_ATTRIBUTE_STRIDE
            );

            this.glVertexAttribDivisor(this.a_lineColor_loc, 0);
            this.glVertexAttribDivisor(this.a_lineThicknessAndLength_loc, 0);
            this.glVertexAttribDivisor(this.a_penPoints_loc, 0);
        } else {
            gl.drawArrays(gl.TRIANGLES, 0, (end - start) / PEN_ATTRIBUTE_STRIDE);
        }
    }

    /**
     * React to a change in the renderer's native size.
     * @param {object} event - The change event.
     */
    onNativeSizeChanged (event) {
        this._drawWaiting();

        // tw: keep track of native size
        this._nativeSize = event.newSize;
        this._setCanvasSize([
            event.newSize[0] * this.renderQuality,
            event.newSize[1] * this.renderQuality
        ]);
        this.emitWasAltered();
    }

    /**
     * Draw all lines and stamps that are waiting. Do this before using the layer or changing its size.
     */
    _drawWaiting () {
        if (this._renderer._regionId === this._lineOnBufferDrawRegionId) {
            this._renderer._doExitDrawRegion();
        }
    }

    /**
     * Set the size of the pen canvas.
     * @param {Array<int>} canvasSize - the new width and height for the canvas.
     * @private
     */
    _setCanvasSize (canvasSize) {
        const [width, height] = canvasSize;

        // tw: do not resize if new size === old size
        if (this._size && this._size[0] === width && this._size[1] === height) {
            return;
        }

        this._size = canvasSize;
        // tw: use native size for Drawable positioning logic
        this._rotationCenter[0] = this._nativeSize[0] / 2;
        this._rotationCenter[1] = this._nativeSize[1] / 2;

        const gl = this._renderer.gl;

        // tw: store current texture to redraw it later
        const oldTexture = this._texture;

        this._texture = twgl.createTexture(
            gl,
            {
                mag: gl.NEAREST,
                min: gl.NEAREST,
                wrap: gl.CLAMP_TO_EDGE,
                width,
                height
            }
        );

        const attachments = [
            {
                format: gl.RGBA,
                attachment: this._texture
            }
        ];

        if (this.framebufferInfo) {
            // tw: resize framebuffer info doesn't work here, so always make a new framebuffer
            // twgl.resizeFramebufferInfo(gl, this.framebufferInfo, attachments, width, height);
            this.framebufferInfo = twgl.createFramebufferInfo(gl, attachments, width, height);
        } else {
            this.framebufferInfo = twgl.createFramebufferInfo(gl, attachments, width, height);
        }

        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        // tw: preserve old texture when resizing
        if (oldTexture) {
            this._drawPenTexture(oldTexture);
        }

        this._silhouettePixels = new Uint8Array(Math.floor(width * height * 4));
        this._silhouetteImageData = new ImageData(width, height);
        this._isTrackingLines = false;
        this._squareSize = Math.max(SQUARE_SIZE, Math.ceil(SQUARE_SIZE * this.renderQuality));
        this._squareColumns = Math.ceil(width / this._squareSize);
        this._squareRows = Math.ceil(height / this._squareSize);
        this._squares = new Uint8Array(this._squareColumns * this._squareRows);
        this.hasOutdatedSquares = false;

        this.markLayerChanged();
    }

    // tw: sets the "quality" of the pen skin
    setRenderQuality (quality) {
        if (this.renderQuality === quality) {
            return;
        }
        this._drawWaiting();
        this.renderQuality = quality;
        this._setCanvasSize([Math.round(this._nativeSize[0] * quality), Math.round(this._nativeSize[1] * quality)]);
    }

    /**
     * If there have been pen operations that have dirtied the canvas, update
     * now before someone wants to use our silhouette.
     */
    updateSilhouette () {
        this._drawWaiting();
        if (this._silhouetteDirty || this.hasOutdatedSquares) {
            this._renderer.enterDrawRegion(this._usePenBufferDrawRegionId);
            // Sample the framebuffer's pixels into the silhouette instance
            const gl = this._renderer.gl;
            gl.readPixels(
                0, 0,
                this._size[0], this._size[1],
                gl.RGBA, gl.UNSIGNED_BYTE, this._silhouettePixels
            );

            this._silhouetteImageData.data.set(this._silhouettePixels);
            this._silhouette.update(this._silhouetteImageData, true /* isPremultiplied */);

            this._silhouetteDirty = false;
            this._forgetSquares();
        }
    }

    _forgetSquares () {
        if (this.hasOutdatedSquares) {
            this._squares.fill(0);
            this.hasOutdatedSquares = false;
        }
    }

    /**
     * Remember where the silhouette will be outdated because of some lines.
     * @param {Float32Array} lines - see {@link drawLines}.
     * @param {number} start - index where the first line starts.
     * @param {number} end - index where the last line ends.
     */
    _trackLines (lines, start, end) {
        // If everything is outdated anyway, or soon will be, this has no use.
        if (this._silhouetteDirty || this._isWaiting()) return;
        this._trackedLines += (end - start) / PEN_ATTRIBUTE_STRIDE;
        if (this._trackedLines > MAX_TRACKED_LINES) {
            this._isTrackingLines = false;
            this._silhouetteDirty = true;
            return;
        }
        const middleX = this._size[0] / 2;
        const middleY = this._size[1] / 2;
        for (let i = start; i < end; i += PEN_ATTRIBUTE_STRIDE) {
            const x = lines[i + 6] + middleX;
            const y = lines[i + 7] + middleY;
            const dx = lines[i + 8];
            const dy = lines[i + 9];
            // The shader makes edges smooth, and nearly everything about pixels is rounded somewhere.
            const margin = (lines[i + 4] / 2) + 3;
            const length = Math.max(Math.abs(dx), Math.abs(dy));
            if (!(Math.abs(x) + Math.abs(y) + length + margin < 1e5)) {
                // Also if something isn't a number
                this._silhouetteDirty = true;
                return;
            }
            // The rectangle around a long diagonal line would be much larger than the line.
            const parts = dx === 0 || dy === 0 ? 1 : Math.ceil(length / (this._squareSize * 2)) || 1;
            for (let j = 0; j < parts; j++) {
                const startX = x + (dx * j / parts);
                const startY = y + (dy * j / parts);
                const endX = x + (dx * (j + 1) / parts);
                const endY = y + (dy * (j + 1) / parts);
                this._markSquares(
                    Math.min(startX, endX) - margin, Math.max(startX, endX) + margin,
                    Math.min(startY, endY) - margin, Math.max(startY, endY) + margin
                );
            }
        }
    }

    /**
     * All of these are in pixels of the layer.
     * @param {number} left
     * @param {number} right
     * @param {number} first
     * @param {number} last
     */
    _markSquares (left, right, first, last) {
        const {_squareSize: size, _squareColumns: columns, _squares: squares} = this;
        const firstColumn = Math.max(0, Math.floor(left / size));
        const lastColumn = Math.min(columns - 1, Math.floor(right / size));
        const firstRow = Math.max(0, Math.floor(first / size));
        const lastRow = Math.min(this._squareRows - 1, Math.floor(last / size));
        if (firstColumn > lastColumn || firstRow > lastRow) return;
        for (let row = firstRow; row <= lastRow; row++) {
            for (let column = firstColumn; column <= lastColumn; column++) squares[(row * columns) + column] = 1;
        }
        this.hasOutdatedSquares = true;
    }

    /**
     * Same as updateSilhouette(), but the silhouette can stay outdated outside of an area. Getting pixels from the GPU is
     * slow, and in many projects sprites draw lines and then ask about colors somewhere else. If something is still
     * outdated after this, hasOutdatedSquares is true.
     * @param {number} left - in Scratch units, like the other ones
     * @param {number} right
     * @param {number} bottom
     * @param {number} top
     */
    updateSilhouetteArea (left, right, bottom, top) {
        this._trackedLines = 0;
        if (!this._isTrackingLines || this._silhouetteDirty || this._isWaiting() || !this._canWait()) {
            this.updateSilhouette();
            this._isTrackingLines = this._canWait();
            return;
        }
        if (!this.hasOutdatedSquares) return;

        const {_squareSize: size, _squareColumns: columns, _squareRows: rows, _squares: squares} = this;
        const [width, height] = this._size;
        const quality = this.renderQuality;
        const margin = 3 + (2 * quality);
        const firstColumn = Math.max(0, Math.floor(((left * quality) + (width / 2) - margin) / size));
        const lastColumn = Math.min(columns - 1, Math.floor(((right * quality) + (width / 2) + margin) / size));
        const firstRow = Math.max(0, Math.floor(((height / 2) - (top * quality) - margin) / size));
        const lastRow = Math.min(rows - 1, Math.floor(((height / 2) - (bottom * quality) + margin) / size));
        if (Number.isNaN(firstColumn + lastColumn + firstRow + lastRow)) {
            this.updateSilhouette();
            return;
        }
        let isOutdated = false;
        for (let row = firstRow; row <= lastRow && !isOutdated; row++) {
            for (let column = firstColumn; column <= lastColumn; column++) {
                if (squares[(row * columns) + column] !== 0) {
                    isOutdated = true;
                    break;
                }
            }
        }
        if (!isOutdated) return;

        // Update all squares at once, because there will be questions about the other ones too.
        let minColumn = Infinity;
        let maxColumn = -1;
        let minRow = Infinity;
        let maxRow = -1;
        for (let i = 0; i < squares.length; i++) {
            if (squares[i] === 0) continue;
            const column = i % columns;
            const row = (i - column) / columns;
            if (column < minColumn) minColumn = column;
            if (column > maxColumn) maxColumn = column;
            if (row < minRow) minRow = row;
            maxRow = row;
        }
        this._drawWaiting();
        const firstX = minColumn * size;
        const firstY = minRow * size;
        const areaWidth = Math.min(width, (maxColumn + 1) * size) - firstX;
        const areaHeight = Math.min(height, (maxRow + 1) * size) - firstY;
        this._renderer.enterDrawRegion(this._usePenBufferDrawRegionId);
        const gl = this._renderer.gl;
        gl.readPixels(firstX, firstY, areaWidth, areaHeight, gl.RGBA, gl.UNSIGNED_BYTE, this._silhouettePixels);
        const {data} = this._silhouetteImageData;
        for (let row = 0; row < areaHeight; row++) {
            const from = row * areaWidth * 4;
            data.set(
                this._silhouettePixels.subarray(from, from + (areaWidth * 4)),
                (((firstY + row) * width) + firstX) * 4
            );
        }
        this._forgetSquares();

        const change = this.silhouetteChange;
        change.from = this._silhouette.version;
        this._silhouette.noteChangedPixels();
        change.to = this._silhouette.version;
        change.left = Math.floor((firstX - (width / 2) - margin) / quality);
        change.right = Math.ceil((firstX + areaWidth - (width / 2) + margin) / quality);
        change.bottom = Math.floor(((height / 2) - firstY - areaHeight - margin) / quality);
        change.top = Math.ceil(((height / 2) - firstY + margin) / quality);
    }
}

/** To find out whether an extension replaced them. */
PenSkin.originalDrawLine = PenSkin.prototype.drawLine;
PenSkin.originalDrawPoint = PenSkin.prototype.drawPoint;

// Extensions can replace these. See canBatchStamp().
const originalFlushLines = PenSkin.prototype._flushLines;
const originalSVGTexture = SVGSkin.prototype.getTexture;
const originalBitmapTexture = BitmapSkin.prototype.getTexture;

module.exports = PenSkin;
