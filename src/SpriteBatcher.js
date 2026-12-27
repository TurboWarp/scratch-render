const ShaderManager = require('./ShaderManager');
const StampBuffer = require('./StampBuffer');
const log = require('./util/log');

const {STAMP_BYTES, FIELDS} = StampBuffer;

const COLOR_MASK = ShaderManager.EFFECT_INFO.color.mask;
const BRIGHTNESS_MASK = ShaderManager.EFFECT_INFO.brightness.mask;
const GHOST_MASK = ShaderManager.EFFECT_INFO.ghost.mask;
const FISHEYE_MASK = ShaderManager.EFFECT_INFO.fisheye.mask;
const WHIRL_MASK = ShaderManager.EFFECT_INFO.whirl.mask;
const PIXELATE_MASK = ShaderManager.EFFECT_INFO.pixelate.mask;
const MOSAIC_MASK = ShaderManager.EFFECT_INFO.mosaic.mask;
const SHAPE_MASK = FISHEYE_MASK | WHIRL_MASK | PIXELATE_MASK | MOSAIC_MASK;

/**
 * Each sprite or pen line is one instance with 3 attributes of 4 floats:
 * - a_shape: the 4 numbers of the model matrix that rotate and scale. For lines: x, y, x difference, y difference
 * - a_info: x, y, texture unit, effects (EFFECT_*). For lines: thickness, length, 0, -1
 * - a_look: color effect, brightness effect, ghost effect, unused. For lines: color
 */
const INSTANCE_FLOATS = 12;
const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
const MAX_INSTANCES = 16384;

/**
 * Effects that change shapes are rare, so they have a buffer of their own which is only used if something needs it:
 * - a_distortion: fisheye, whirl, pixelate, mosaic
 * - a_skinSize: width and height of the skin
 * Only instances that have one of these effects have valid values.
 */
const DISTORTION_FLOATS = 6;
const DISTORTION_BYTES = DISTORTION_FLOATS * 4;

/** Effects in a_info. The shader has the same numbers. */
const EFFECT_COLOR = 1;
const EFFECT_BRIGHTNESS = 2;
const EFFECT_FISHEYE = 4;
const EFFECT_WHIRL = 8;
const EFFECT_PIXELATE = 16;
const EFFECT_MOSAIC = 32;

/**
 * @param {number} effects Bitmask of ShaderManager.EFFECT_INFO with at least one effect that changes the shape
 * @returns {number} Bitmask of EFFECT_*
 */
const getDistortionBits = effects => (
    ((effects & FISHEYE_MASK) === 0 ? 0 : EFFECT_FISHEYE) |
    ((effects & WHIRL_MASK) === 0 ? 0 : EFFECT_WHIRL) |
    ((effects & PIXELATE_MASK) === 0 ? 0 : EFFECT_PIXELATE) |
    ((effects & MOSAIC_MASK) === 0 ? 0 : EFFECT_MOSAIC)
);

/** Number of floats per line in PenSkin#attribute_data. */
const LINE_FLOATS = 10;

/**
 * If at least this many lines are next to each other, they are drawn from their own buffer with their own shader. That
 * takes about 20 WebGL calls, but the lines don't have to be copied and take fewer bytes.
 */
const LONG_LINE_RUN = 1000 * LINE_FLOATS;

/**
 * How often to wait for the shader if the browser can't tell when it is ready. {@link SpriteBatcher#isReady} is called
 * once per frame.
 */
const MAX_FRAMES_TO_WAIT = 60;

/** Texture units used at once. WebGL 2 guarantees that there are 16. */
const MAX_UNITS = 16;

const fround = Math.fround;

/** Passed to Skin#useNearest instead of a drawable. */
const __stamped = {enabledEffects: 0, _direction: 90};
const __scale = [0, 0];

/**
 * Draws many sprites with few WebGL calls: up to 16 different textures and any number of sprites in one draw call. The
 * GPU blends the instances of a draw call in order, so the result is the same as drawing them one by one.
 *
 * Positions can be rounded differently than in RenderWebGL#penStamp, where every stamp has its own viewport. In rare
 * cases that moves the edge of a sprite with an unusual size or direction by one pixel, or changes a color by 1/255.
 */
class SpriteBatcher {
    /**
     * @param {WebGL2RenderingContext} gl The context. Use {@link isSupported} first.
     */
    constructor (gl) {
        this._gl = gl;

        /**
         * There is just one program for everything, because compiling takes 100 ms and more with some drivers.
         * @type {WebGLProgram|null}
         */
        this._program = null;
        this._shaders = [];
        this._isReady = false;
        this._hasFailed = false;
        this._framesWaited = 0;
        this._projectionLocation = null;
        this._stageSizeLocation = null;
        this._skinsLocation = null;

        /** Which texture unit each sampler of the shader uses. */
        this._unitMap = new Int32Array(MAX_UNITS);
        /** For how many units _unitMap was made. */
        this._unitMapCount = 0;

        this._instances = new Float32Array(MAX_INSTANCES * INSTANCE_FLOATS);
        this._instanceCount = 0;
        /** Same order as _instances. Created when it is needed. */
        this._distortions = null;
        this._hasDistortions = false;

        /**
         * What has to be drawn, in order. For sprites: index of the first instance and number of instances.
         * For long runs of lines: start and end in the buffer of lines.
         * @type {Array<{isLines: boolean, start: number, end: number, bindEnd: number}>}
         */
        this._draws = [];
        this._drawCount = 0;

        // Textures to bind before the draws. Every draw has the ones from the previous draw's bindEnd to its own.
        this._bindUnits = [];
        this._bindTextures = [];
        this._bindNearest = [];
        this._bindCount = 0;

        // Which texture is in which unit
        this._unitTextures = new Array(MAX_UNITS).fill(null);
        this._unitNearest = new Array(MAX_UNITS).fill(false);
        /** Which draw used the unit last. */
        this._unitLastDraw = new Int32Array(MAX_UNITS);
        this._unitCount = 0;

        this._vao = gl.createVertexArray();
        this._quadBuffer = gl.createBuffer();
        this._instanceBuffer = gl.createBuffer();
        this._distortionBuffer = gl.createBuffer();
        gl.bindVertexArray(this._vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this._quadBuffer);
        // Same corners in the same order as RenderWebGL#_createGeometry, so that pixels on the diagonal are the same.
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
            -0.5, -0.5,
            0.5, -0.5,
            -0.5, 0.5,
            -0.5, 0.5,
            0.5, -0.5,
            0.5, 0.5
        ]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        for (let i = 1; i <= 3; i++) {
            gl.enableVertexAttribArray(i);
            gl.vertexAttribDivisor(i, 1);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, this._distortionBuffer);
        gl.vertexAttribDivisor(4, 1);
        gl.vertexAttribDivisor(5, 1);
        gl.bindVertexArray(null);

        // The same texture can be needed with and without smoothing. Samplers also leave the parameters of the
        // textures alone.
        const createSampler = filter => {
            const sampler = gl.createSampler();
            gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, filter);
            gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, filter);
            gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            return sampler;
        };
        this._nearestSampler = createSampler(gl.NEAREST);
        this._linearSampler = createSampler(gl.LINEAR);

        // Every instance has the same values at all corners, so it doesn't matter which corner they are taken from.
        // Direct3D uses the first one. The default is the last one, which needs an extra shader there.
        this._provokingVertex = gl.getExtension('WEBGL_provoking_vertex');
    }

    /**
     * @param {WebGLRenderingContext} gl A context.
     * @returns {boolean} true if this class can be used with it.
     */
    static isSupported (gl) {
        // Everything also has a path without batching, so it's not worth having a second version for WebGL 1.
        return typeof gl.createSampler === 'function' && typeof gl.drawArraysInstanced === 'function';
    }

    /**
     * Add stamps and the pen lines between them.
     * @param {StampBuffer} stamps The stamps. This only reads it.
     * @param {Float32Array} lines Pen lines in the format of PenSkin#attribute_data
     * @param {number} linesEnd Number of floats used in lines
     * @param {Array<Skin>} skins All skins by ID
     * @param {number} stageWidth Width of the stage in Scratch units
     * @param {number} stageHeight Height of the stage in Scratch units
     * @param {number} quality Pixels per Scratch unit
     * @param {function} flush Draws everything that was added and calls {@link clear}. Called when there is no more
     * space.
     */
    addStamps (stamps, lines, linesEnd, skins, stageWidth, stageHeight, quality, flush) {
        const {count, i32, f32, f64} = stamps;
        const instances = this._instances;
        const halfWidth = stageWidth / 2;
        const halfHeight = stageHeight / 2;
        const penWidth = stageWidth * quality;
        const penHeight = stageHeight * quality;
        const sameSize = penWidth === stageWidth || penHeight === stageHeight;
        let linesDone = 0;

        // Things that are often the same as in the previous stamp
        let direction = NaN;
        let cos = 0;
        let sin = 0;

        for (let i = 0; i < count; i++) {
            const word = i * (STAMP_BYTES / 4);

            const linesBefore = i32[word + FIELDS.LINES_BEFORE];
            if (linesBefore !== linesDone) {
                this.addLines(lines, linesDone, linesBefore, flush);
                linesDone = linesBefore;
            }

            if (this._instanceCount === MAX_INSTANCES) {
                flush();
            }

            const effects = i32[word + FIELDS.EFFECTS];
            let color = 0;
            let brightness = 0;
            let ghost = 1;
            let effectBits = 0;
            if (effects !== 0) {
                if ((effects & GHOST_MASK) !== 0) {
                    ghost = f32[word + FIELDS.GHOST];
                    if (ghost === 0) continue;
                }
                if ((effects & COLOR_MASK) !== 0) {
                    color = f32[word + FIELDS.COLOR];
                    effectBits |= EFFECT_COLOR;
                }
                if ((effects & BRIGHTNESS_MASK) !== 0) {
                    brightness = f32[word + FIELDS.BRIGHTNESS];
                    effectBits |= EFFECT_BRIGHTNESS;
                }
            }

            // This calculates the same matrix as Drawable#_calculateTransform and Drawable#_updateSkinScale, which
            // round to 32 bits in the same places because they store their results in Float32Arrays.
            const newDirection = f64[(i * (STAMP_BYTES / 8)) + FIELDS.DIRECTION];
            if (newDirection !== direction) {
                direction = newDirection;
                const rotation = (270 - direction) * Math.PI / 180;
                cos = fround(Math.cos(rotation));
                sin = fround(Math.sin(rotation));
            }
            const skin = skins[i32[word + FIELDS.SKIN]];
            const scaleX = f32[word + FIELDS.SCALE_X];
            const scaleY = f32[word + FIELDS.SCALE_Y];
            const rotationCenter = skin.rotationCenter;
            const size = skin.size;
            const width = size[0];
            const height = size[1];
            const adjustedX = fround((rotationCenter[0] - (width / 2)) * scaleX / 100);
            const adjustedY = fround(((rotationCenter[1] - (height / 2)) * scaleY / 100) * -1);
            const scaledWidth = fround(width * scaleX / 100);
            const scaledHeight = fround(height * scaleY / 100);
            const m0 = scaledWidth * cos;
            const m1 = scaledWidth * sin;
            const m4 = scaledHeight * -sin;
            const m5 = scaledHeight * cos;
            const x = (cos * adjustedX) + (-sin * adjustedY) + f32[word + FIELDS.X];
            const y = (sin * adjustedX) + (cos * adjustedY) + f32[word + FIELDS.Y];

            // Skip stamps that are outside of the stage. This is also false if something is NaN.
            const visible = (
                Math.abs(x) - ((Math.abs(m0) + Math.abs(m4)) / 2) < halfWidth &&
                Math.abs(y) - ((Math.abs(m1) + Math.abs(m5)) / 2) < halfHeight
            );
            if (!visible) continue;

            if (sameSize) {
                __scale[0] = scaleX;
                __scale[1] = scaleY;
            } else {
                // Same order as in RenderWebGL#_drawThese, because the size of the texture depends on the result.
                __scale[0] = scaleX * penWidth / stageWidth;
                __scale[1] = scaleY * penHeight / stageHeight;
            }
            const texture = skin.getTexture(__scale);
            if (!texture) continue;
            __stamped.enabledEffects = effects;
            __stamped._direction = direction;
            const nearest = skin.useNearest(__scale, __stamped);

            const unit = this._getUnit(texture, nearest);

            const index = this._instanceCount++ * INSTANCE_FLOATS;
            instances[index] = m0;
            instances[index + 1] = m1;
            instances[index + 2] = m4;
            instances[index + 3] = m5;
            instances[index + 4] = x;
            instances[index + 5] = y;
            instances[index + 6] = unit;
            instances[index + 7] = effectBits;
            instances[index + 8] = color;
            instances[index + 9] = brightness;
            instances[index + 10] = ghost;

            if ((effects & SHAPE_MASK) !== 0) {
                instances[index + 7] += getDistortionBits(effects);
                this._setDistortion(
                    f32[word + FIELDS.FISHEYE],
                    f32[word + FIELDS.WHIRL],
                    f32[word + FIELDS.PIXELATE],
                    f32[word + FIELDS.MOSAIC],
                    size
                );
            }
        }

        if (linesDone !== linesEnd) {
            this.addLines(lines, linesDone, linesEnd, flush);
        }
    }

    /**
     * Add effects that change the shape to the last instance.
     * @param {number} fisheye As in Drawable#_uniforms, like the others
     * @param {number} whirl See above
     * @param {number} pixelate See above
     * @param {number} mosaic See above
     * @param {Array<number>} size Size of the skin
     * @private
     */
    _setDistortion (fisheye, whirl, pixelate, mosaic, size) {
        if (this._distortions === null) {
            this._distortions = new Float32Array(MAX_INSTANCES * DISTORTION_FLOATS);
        }
        this._hasDistortions = true;
        const distortions = this._distortions;
        const index = (this._instanceCount - 1) * DISTORTION_FLOATS;
        distortions[index] = fisheye;
        distortions[index + 1] = whirl;
        distortions[index + 2] = pixelate;
        distortions[index + 3] = mosaic;
        distortions[index + 4] = size[0];
        distortions[index + 5] = size[1];
    }

    /**
     * Add a drawable. Its effects have to be in StampBuffer.BATCHED_EFFECTS.
     * @param {Drawable} drawable The drawable
     * @param {WebGLTexture} texture Its texture
     * @param {boolean} nearest true to not smooth the texture
     * @param {function} flush See {@link addStamps}
     */
    addDrawable (drawable, texture, nearest, flush) {
        if (this._instanceCount === MAX_INSTANCES) {
            flush();
        }

        const uniforms = drawable.getUniforms();
        const effects = drawable.enabledEffects;
        let effectBits = 0;
        let ghost = 1;
        if (effects !== 0) {
            if ((effects & GHOST_MASK) !== 0) {
                ghost = uniforms.u_ghost;
                if (ghost === 0) return;
            }
            if ((effects & COLOR_MASK) !== 0) {
                effectBits |= EFFECT_COLOR;
            }
            if ((effects & BRIGHTNESS_MASK) !== 0) {
                effectBits |= EFFECT_BRIGHTNESS;
            }
        }

        const unit = this._getUnit(texture, nearest);
        const matrix = uniforms.u_modelMatrix;
        const instances = this._instances;
        const index = this._instanceCount++ * INSTANCE_FLOATS;
        instances[index] = matrix[0];
        instances[index + 1] = matrix[1];
        instances[index + 2] = matrix[4];
        instances[index + 3] = matrix[5];
        instances[index + 4] = matrix[12];
        instances[index + 5] = matrix[13];
        instances[index + 6] = unit;
        instances[index + 7] = effectBits;
        instances[index + 8] = uniforms.u_color;
        instances[index + 9] = uniforms.u_brightness;
        instances[index + 10] = ghost;

        if ((effects & SHAPE_MASK) !== 0) {
            instances[index + 7] += getDistortionBits(effects);
            this._setDistortion(
                uniforms.u_fisheye,
                uniforms.u_whirl,
                uniforms.u_pixelate,
                uniforms.u_mosaic,
                drawable.skin.size
            );
        }
    }

    /**
     * Add pen lines.
     * @param {Float32Array} lines Pen lines in the format of PenSkin#attribute_data
     * @param {number} start Index of the first float
     * @param {number} end Index after the last float
     * @param {function} flush See {@link addStamps}
     */
    addLines (lines, start, end, flush) {
        if (end - start >= LONG_LINE_RUN) {
            this._endSprites();
            this._addDraw(true, start, end);
            return;
        }

        const instances = this._instances;
        for (let i = start; i < end; i += LINE_FLOATS) {
            if (this._instanceCount === MAX_INSTANCES) {
                flush();
            }
            const index = this._instanceCount++ * INSTANCE_FLOATS;
            instances[index] = lines[i + 6];
            instances[index + 1] = lines[i + 7];
            instances[index + 2] = lines[i + 8];
            instances[index + 3] = lines[i + 9];
            instances[index + 4] = lines[i + 4];
            instances[index + 5] = lines[i + 5];
            instances[index + 6] = 0;
            instances[index + 7] = -1;
            instances[index + 8] = lines[i];
            instances[index + 9] = lines[i + 1];
            instances[index + 10] = lines[i + 2];
            instances[index + 11] = lines[i + 3];
        }
    }

    /**
     * Find the texture unit for a texture. If all units are taken, the least recently used one gets the new texture.
     * @param {WebGLTexture} texture The texture
     * @param {boolean} nearest true to not smooth the texture
     * @returns {number} texture unit
     * @private
     */
    _getUnit (texture, nearest) {
        const textures = this._unitTextures;
        const count = this._unitCount;
        for (let i = 0; i < count; i++) {
            if (textures[i] === texture && this._unitNearest[i] === nearest) {
                this._unitLastDraw[i] = this._drawCount;
                return i;
            }
        }

        let unit = count;
        if (count < MAX_UNITS) {
            this._unitCount++;
        } else {
            unit = 0;
            for (let i = 1; i < MAX_UNITS; i++) {
                if (this._unitLastDraw[i] < this._unitLastDraw[unit]) unit = i;
            }
            if (this._unitLastDraw[unit] === this._drawCount) {
                // Something that isn't drawn yet needs the texture that is there now.
                this._endSprites();
            }
        }
        textures[unit] = texture;
        this._unitNearest[unit] = nearest;
        this._unitLastDraw[unit] = this._drawCount;

        const bind = this._bindCount++;
        this._bindUnits[bind] = unit;
        this._bindTextures[bind] = texture;
        this._bindNearest[bind] = nearest;
        return unit;
    }

    /**
     * Finish the current run of sprites, if there is one.
     * @private
     */
    _endSprites () {
        let start = 0;
        for (let i = this._drawCount - 1; i >= 0; i--) {
            if (!this._draws[i].isLines) {
                start = this._draws[i].end;
                break;
            }
        }
        if (start !== this._instanceCount) {
            this._addDraw(false, start, this._instanceCount);
        }
    }

    /**
     * @param {boolean} isLines See {@link _draws}
     * @param {number} start See {@link _draws}
     * @param {number} end See {@link _draws}
     * @private
     */
    _addDraw (isLines, start, end) {
        if (this._drawCount === this._draws.length) {
            this._draws.push({isLines: false, start: 0, end: 0, bindEnd: 0});
        }
        const draw = this._draws[this._drawCount++];
        draw.isLines = isLines;
        draw.start = start;
        draw.end = end;
        draw.bindEnd = this._bindCount;
    }

    /**
     * Forget everything that was added.
     */
    clear () {
        this._instanceCount = 0;
        this._hasDistortions = false;
        this._drawCount = 0;
        // Don't keep textures alive.
        this._bindTextures.fill(null, 0, this._bindCount);
        this._bindCount = 0;
        this._unitTextures.fill(null, 0, this._unitCount);
        this._unitCount = 0;
        this._unitLastDraw.fill(0);
    }

    /**
     * Draw everything that was added to the current framebuffer and viewport, then forget it. Needs {@link isReady}.
     * This changes the current program, active texture unit, and textures.
     * @param {module:twgl/m4.Mat4} projection The projection matrix for sprites
     * @param {Array<number>} stageSize Width and height of the framebuffer
     * @param {function} [drawLines] Called with start and end to draw a long run of lines. It can change the program.
     */
    draw (projection, stageSize, drawLines) {
        this._endSprites();
        if (this._drawCount === 0) {
            this.clear();
            return;
        }

        const gl = this._gl;
        const units = this._unitCount;
        if (this._instanceCount !== 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer);
            // Not bufferSubData, for the same reason as in PenSkin#_flushLines.
            gl.bufferData(
                gl.ARRAY_BUFFER,
                this._instances,
                gl.STREAM_DRAW,
                0,
                this._instanceCount * INSTANCE_FLOATS
            );
            if (this._hasDistortions) {
                gl.bindBuffer(gl.ARRAY_BUFFER, this._distortionBuffer);
                gl.bufferData(
                    gl.ARRAY_BUFFER,
                    this._distortions,
                    gl.STREAM_DRAW,
                    0,
                    this._instanceCount * DISTORTION_FLOATS
                );
            }
        }

        let ready = false;
        let bind = 0;
        for (let i = 0; i < this._drawCount; i++) {
            const {isLines, start, end, bindEnd} = this._draws[i];
            if (isLines) {
                if (ready) {
                    this._leave();
                    ready = false;
                }
                drawLines(start, end);
                continue;
            }

            if (!ready) {
                this._enter(projection, stageSize, units);
                ready = true;
            }
            for (; bind < bindEnd; bind++) {
                const unit = this._bindUnits[bind];
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, this._bindTextures[bind]);
                gl.bindSampler(unit, this._bindNearest[bind] ? this._nearestSampler : this._linearSampler);
            }
            if (this._hasDistortions) {
                const distortionOffset = start * DISTORTION_BYTES;
                gl.bindBuffer(gl.ARRAY_BUFFER, this._distortionBuffer);
                gl.vertexAttribPointer(4, 4, gl.FLOAT, false, DISTORTION_BYTES, distortionOffset);
                gl.vertexAttribPointer(5, 2, gl.FLOAT, false, DISTORTION_BYTES, distortionOffset + 16);
                gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer);
            }
            const offset = start * INSTANCE_BYTES;
            gl.vertexAttribPointer(1, 4, gl.FLOAT, false, INSTANCE_BYTES, offset);
            gl.vertexAttribPointer(2, 4, gl.FLOAT, false, INSTANCE_BYTES, offset + 16);
            gl.vertexAttribPointer(3, 4, gl.FLOAT, false, INSTANCE_BYTES, offset + 32);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
        }
        if (ready) {
            this._leave();
        }

        // Everything else expects that there are no samplers.
        for (let i = 0; i < units; i++) {
            gl.bindSampler(i, null);
        }
        gl.activeTexture(gl.TEXTURE0);
        this.clear();
    }

    /**
     * Set up the state for drawing sprites.
     * @param {module:twgl/m4.Mat4} projection See {@link draw}
     * @param {Array<number>} stageSize See {@link draw}
     * @param {number} units Number of texture units that are used
     * @private
     */
    _enter (projection, stageSize, units) {
        const gl = this._gl;
        gl.useProgram(this._program);
        gl.uniformMatrix4fv(this._projectionLocation, false, projection);
        gl.uniform2f(this._stageSizeLocation, stageSize[0], stageSize[1]);
        if (this._unitMapCount !== units) {
            // Units that aren't used could have no texture, or the one that we are drawing to.
            this._unitMap.fill(0);
            for (let i = 0; i < units; i++) {
                this._unitMap[i] = i;
            }
            gl.uniform1iv(this._skinsLocation, this._unitMap);
            this._unitMapCount = units;
        }
        gl.bindVertexArray(this._vao);
        for (let i = 4; i <= 5; i++) {
            if (this._hasDistortions) {
                gl.enableVertexAttribArray(i);
            } else {
                gl.disableVertexAttribArray(i);
            }
        }
        // Drawing lines or creating a texture could have changed this.
        gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer);
        if (this._provokingVertex) {
            this._provokingVertex.provokingVertexWEBGL(this._provokingVertex.FIRST_VERTEX_CONVENTION_WEBGL);
        }
    }

    /**
     * Undo the parts of {@link _enter} that other code would not expect.
     * @private
     */
    _leave () {
        const gl = this._gl;
        gl.bindVertexArray(null);
        if (this._provokingVertex) {
            this._provokingVertex.provokingVertexWEBGL(this._provokingVertex.LAST_VERTEX_CONVENTION_WEBGL);
        }
    }

    /**
     * Compiling the shader takes a while, so that happens in the background. Call this once per frame. The first call
     * starts it.
     * @returns {boolean} true if {@link draw} can be used.
     */
    isReady () {
        if (this._isReady || this._hasFailed) {
            return this._isReady;
        }

        const gl = this._gl;
        if (this._program === null) {
            this._startCompiling();
            return false;
        }

        const extension = gl.getExtension('KHR_parallel_shader_compile');
        const isDone = extension ?
            gl.getProgramParameter(this._program, extension.COMPLETION_STATUS_KHR) :
            ++this._framesWaited >= MAX_FRAMES_TO_WAIT;
        if (!isDone && !gl.isContextLost()) {
            return false;
        }

        if (!gl.getProgramParameter(this._program, gl.LINK_STATUS)) {
            // Everything can also be drawn without this, so it's not a reason to stop.
            this._hasFailed = true;
            log.error('Could not compile batch shader', ...this._shaders.map(i => gl.getShaderInfoLog(i)));
            return false;
        }
        this._projectionLocation = gl.getUniformLocation(this._program, 'u_projectionMatrix');
        this._stageSizeLocation = gl.getUniformLocation(this._program, 'u_stageSize');
        this._skinsLocation = gl.getUniformLocation(this._program, 'u_skins[0]');
        this._isReady = true;
        return true;
    }

    /**
     * @private
     */
    _startCompiling () {
        const cases = [];
        for (let i = 0; i < MAX_UNITS; i++) {
            cases.push(`case ${i}: return textureLod(u_skins[${i}], texCoord, 0.0);`);
        }
        const defines = `#version 300 es\n#define SKIN_COUNT ${MAX_UNITS}\n`;
        const fragmentShader = require('./shaders/batch.frag?raw').replace('SKIN_CASES', cases.join('\n'));

        const gl = this._gl;
        const compile = (type, source) => {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, defines + source);
            gl.compileShader(shader);
            return shader;
        };
        this._shaders = [
            compile(gl.VERTEX_SHADER, require('./shaders/batch.vert?raw')),
            compile(gl.FRAGMENT_SHADER, fragmentShader)
        ];
        this._program = gl.createProgram();
        this._shaders.forEach(i => gl.attachShader(this._program, i));
        // Don't ask for any result here because that would wait for it.
        gl.linkProgram(this._program);
    }
}

module.exports = SpriteBatcher;
