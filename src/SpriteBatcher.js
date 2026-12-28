const ShaderManager = require('./ShaderManager');
const StampBuffer = require('./StampBuffer');
const {distortBox} = require('./VisibleBox');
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
 * Things that are rare have a buffer of their own which is only used if something needs it:
 * - a_distortion: fisheye, whirl, pixelate, mosaic
 * - a_skinPart: which part of the skin the texture has. For the pixelate effect, width and height of the whole skin
 * - a_part: the part of the skin that has to be drawn as left, top, right, bottom in texture coordinates
 * - a_clip: nothing outside of this is drawn: left, bottom, right, top in pixels
 * Only instances that need them have valid values.
 */
const DISTORTION_FLOATS = 16;
const DISTORTION_BYTES = DISTORTION_FLOATS * 4;

/** Effects in a_info. The shader has the same numbers. */
const EFFECT_COLOR = 1;
const EFFECT_BRIGHTNESS = 2;
const EFFECT_FISHEYE = 4;
const EFFECT_WHIRL = 8;
const EFFECT_PIXELATE = 16;
const EFFECT_MOSAIC = 32;
/** Not an effect: only a_part of the skin has to be drawn. */
const EFFECT_PART = 64;
/** Not an effect: a_clip is used. */
const EFFECT_CLIP = 128;
/**
 * Not an effect: the texture only has a part of the skin. a_skinPart has the values of {@link TexturePart}. Always used
 * together with EFFECT_PART. The first one is for sprites without effects that change the shape, and the other one for
 * sprites with them.
 */
const EFFECT_PART_TEXTURE = 256;
const EFFECT_PART_TEXTURE_DISTORTED = 512;

/** If at least this many pixels are covered, it can be worth to find out which part of the skin is visible. */
const LARGE_AREA = 20000;
/** Only draw a part if it is at most this much of the skin. */
const SMALL_PART = 0.8;

/**
 * There is a shader for everything, and there are shaders with only some of these parts, which are quicker for the GPU.
 * The ones for effects have the same number as EFFECT_*.
 */
const FEATURE_LINES = 2;
const FEATURE_MANY_SKINS = 64;
const FEATURE_CLIP = EFFECT_CLIP;
const FEATURE_EFFECTS = EFFECT_COLOR | EFFECT_FISHEYE | EFFECT_WHIRL | EFFECT_PIXELATE | EFFECT_MOSAIC;
const ALL_FEATURES = FEATURE_LINES | FEATURE_MANY_SKINS | FEATURE_CLIP | FEATURE_EFFECTS;

/** Names in the shader */
const FEATURE_NAMES = [
    [EFFECT_COLOR, 'color'],
    [FEATURE_LINES, 'lines'],
    [EFFECT_FISHEYE, 'fisheye'],
    [EFFECT_WHIRL, 'whirl'],
    [EFFECT_PIXELATE, 'pixelate'],
    [EFFECT_MOSAIC, 'mosaic'],
    [FEATURE_CLIP, 'clip']
];

/** How often a set of features has to be used until it gets a shader of its own. */
const USES_BEFORE_COMPILING = 10;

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
const __part = [0, 0, 1, 1];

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
         * Shaders by the features they have. The one with ALL_FEATURES can always be used.
         * @type {Map<number, {program: WebGLProgram, isReady: boolean, hasFailed: boolean}>}
         */
        this._programs = new Map();
        /** true after {@link warmUp} */
        this.isWarm = false;
        /** How often each set of features was used. */
        this._uses = new Map();
        this._parallelCompile = gl.getExtension('KHR_parallel_shader_compile');

        this._instances = new Float32Array(MAX_INSTANCES * INSTANCE_FLOATS);
        this._instanceCount = 0;
        /** Same order as _instances. Created when it is needed. */
        this._distortions = null;
        this._hasDistortions = false;
        /** Bitmask of FEATURE_* that the instances need. */
        this._features = 0;

        /** Set this to false if the vertex attributes outside of this class must not change. */
        this.canDrawLongLineRuns = true;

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
        for (let i = 4; i <= 7; i++) {
            gl.vertexAttribDivisor(i, 1);
        }
        gl.bindVertexArray(null);

        /** Used if there is nothing else to put into a texture unit. */
        this._emptyTexture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this._emptyTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);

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
     * @param {number} effects Bitmask of ShaderManager.EFFECT_INFO
     * @returns {boolean} true if the result of Skin#getTexturePart can be used
     */
    static canUsePart (effects) {
        // The pixelate and mosaic effects would need more calculations in the shader.
        return (effects & (PIXELATE_MASK | MOSAIC_MASK)) === 0;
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
            const reachX = (Math.abs(m0) + Math.abs(m4)) / 2;
            const reachY = (Math.abs(m1) + Math.abs(m5)) / 2;
            const visible = Math.abs(x) - reachX < halfWidth && Math.abs(y) - reachY < halfHeight;
            if (!visible) continue;

            let hasPart = false;
            const coveredArea = (
                (Math.min(halfWidth, x + reachX) - Math.max(-halfWidth, x - reachX)) *
                (Math.min(halfHeight, y + reachY) - Math.max(-halfHeight, y - reachY))
            );
            if (coveredArea > LARGE_AREA && (effects & (PIXELATE_MASK | MOSAIC_MASK)) === 0) {
                const box = skin.getVisibleBox();
                if (box !== null) {
                    distortBox(
                        box,
                        // Two pixels of the pen layer. The texture can have pixels that are twice as large.
                        2 / Math.max(1, Math.min(Math.abs(scaledWidth), Math.abs(scaledHeight))),
                        (effects & FISHEYE_MASK) === 0 ? 1 : f32[word + FIELDS.FISHEYE],
                        (effects & WHIRL_MASK) === 0 ? 0 : f32[word + FIELDS.WHIRL],
                        __part
                    );
                    hasPart = (__part[2] - __part[0]) * (__part[3] - __part[1]) < SMALL_PART;
                }
            }

            if (sameSize) {
                __scale[0] = scaleX;
                __scale[1] = scaleY;
            } else {
                // Same order as in RenderWebGL#_drawThese, because the size of the texture depends on the result.
                __scale[0] = scaleX * penWidth / stageWidth;
                __scale[1] = scaleY * penHeight / stageHeight;
            }
            const texturePart = skin.hasTextureParts && SpriteBatcher.canUsePart(effects) ?
                skin.getTexturePart(__scale) : null;
            const texture = texturePart === null ? skin.getTexture(__scale) : texturePart.texture;
            if (!texture) continue;
            if (texturePart !== null) {
                this._findPart(
                    skin, scaledWidth, scaledHeight, effects, f32[word + FIELDS.FISHEYE], f32[word + FIELDS.WHIRL]
                );
                hasPart = true;
            }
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

            this._features |= effectBits & EFFECT_COLOR;
            if (hasPart) {
                instances[index + 7] += EFFECT_PART;
                this._setPart(__part);
            }
            if (f32[word + FIELDS.CLIP_LEFT] < f32[word + FIELDS.CLIP_RIGHT]) {
                instances[index + 7] += EFFECT_CLIP;
                this._features |= FEATURE_CLIP;
                const clipIndex = this._useDistortions() + 12;
                for (let j = 0; j < 4; j++) {
                    this._distortions[clipIndex + j] = f32[word + FIELDS.CLIP_LEFT + j];
                }
            }
            if ((effects & SHAPE_MASK) !== 0) {
                const bits = getDistortionBits(effects);
                this._features |= bits;
                instances[index + 7] += bits;
                this._setDistortion(
                    f32[word + FIELDS.FISHEYE],
                    f32[word + FIELDS.WHIRL],
                    f32[word + FIELDS.PIXELATE],
                    f32[word + FIELDS.MOSAIC],
                    size
                );
            }
            if (texturePart !== null) {
                this._setTexturePart(texturePart, effects, index);
            }
        }

        if (linesDone !== linesEnd) {
            this.addLines(lines, linesDone, linesEnd, flush);
        }
    }

    /**
     * @returns {number} Index of the last instance in _distortions
     * @private
     */
    _useDistortions () {
        if (this._distortions === null) {
            this._distortions = new Float32Array(MAX_INSTANCES * DISTORTION_FLOATS);
        }
        this._hasDistortions = true;
        return (this._instanceCount - 1) * DISTORTION_FLOATS;
    }

    /**
     * Only draw a part of the last instance.
     * @param {Array<number>} part See a_part
     * @private
     */
    _setPart (part) {
        const index = this._useDistortions();
        for (let i = 0; i < 4; i++) {
            this._distortions[index + 8 + i] = part[i];
        }
    }

    /**
     * Find out which part of a skin has to be drawn if its texture is only a part. The result is __part.
     * @param {Skin} skin The skin
     * @param {number} width Its width on the stage. Can be negative.
     * @param {number} height Its height on the stage. Can be negative.
     * @param {number} effects Bitmask of ShaderManager.EFFECT_INFO
     * @param {number} fisheye As in Drawable#_uniforms, if it is in effects
     * @param {number} whirl See above
     * @private
     */
    _findPart (skin, width, height, effects, fisheye, whirl) {
        // The box is known because the texture was made with it.
        distortBox(
            skin._visibleBox,
            2 / Math.max(1, Math.min(Math.abs(width), Math.abs(height))),
            (effects & FISHEYE_MASK) === 0 ? 1 : fisheye,
            (effects & WHIRL_MASK) === 0 ? 0 : whirl,
            __part
        );
    }

    /**
     * The texture of the last instance only has a part of the skin. Call this after {@link _setDistortion}.
     * @param {import('./Skin').TexturePart} part The part
     * @param {number} effects Bitmask of ShaderManager.EFFECT_INFO
     * @param {number} instance Index of the last instance in _instances
     * @private
     */
    _setTexturePart (part, effects, instance) {
        this._instances[instance + 7] +=
            (effects & SHAPE_MASK) === 0 ? EFFECT_PART_TEXTURE : EFFECT_PART_TEXTURE_DISTORTED;
        const index = this._useDistortions() + 4;
        const distortions = this._distortions;
        distortions[index] = part.left;
        distortions[index + 1] = part.top;
        distortions[index + 2] = part.scaleX;
        distortions[index + 3] = part.scaleY;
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
        const index = this._useDistortions();
        const distortions = this._distortions;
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
     * @param {import('./Skin').TexturePart|null} [texturePart] If the texture is only a part of the skin, which part.
     * Needs {@link canUsePart}.
     */
    addDrawable (drawable, texture, nearest, flush, texturePart = null) {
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

        this._features |= effectBits & EFFECT_COLOR;
        if (texturePart !== null) {
            const skin = drawable.skin;
            const size = skin.size;
            const scale = drawable.scale;
            this._findPart(
                skin, size[0] * scale[0] / 100, size[1] * scale[1] / 100, effects, uniforms.u_fisheye, uniforms.u_whirl
            );
            instances[index + 7] += EFFECT_PART;
            this._setPart(__part);
        }
        if ((effects & SHAPE_MASK) !== 0) {
            const bits = getDistortionBits(effects);
            this._features |= bits;
            instances[index + 7] += bits;
            this._setDistortion(
                uniforms.u_fisheye,
                uniforms.u_whirl,
                uniforms.u_pixelate,
                uniforms.u_mosaic,
                drawable.skin.size
            );
        }
        if (texturePart !== null) {
            this._setTexturePart(texturePart, effects, index);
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
        if (end - start >= LONG_LINE_RUN && this.canDrawLongLineRuns) {
            this._endSprites();
            this._addDraw(true, start, end);
            return;
        }

        const instances = this._instances;
        for (let i = start; i < end; i += LINE_FLOATS) {
            if (this._instanceCount === MAX_INSTANCES) {
                flush();
            }
            this._features |= FEATURE_LINES;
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
        this._features = 0;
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
        let units = this._unitCount;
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

        // The shader can read all units that are used by any of the draws, so all of them need a texture before the
        // first draw. Otherwise there could be an old one, even the one that we are drawing to, which is an error.
        // Units are taken in order, so the first texture of each unit is at the start of the list.
        for (let i = 0; i < units; i++) {
            this._bind(i);
        }

        let ready = false;
        let bind = units;
        if (units === 0) {
            // There are only lines, but the shader still has samplers.
            units = 1;
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this._emptyTexture);
        }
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
                this._bind(bind);
            }
            if (this._hasDistortions) {
                const distortionOffset = start * DISTORTION_BYTES;
                gl.bindBuffer(gl.ARRAY_BUFFER, this._distortionBuffer);
                gl.vertexAttribPointer(4, 4, gl.FLOAT, false, DISTORTION_BYTES, distortionOffset);
                gl.vertexAttribPointer(5, 4, gl.FLOAT, false, DISTORTION_BYTES, distortionOffset + 16);
                gl.vertexAttribPointer(6, 4, gl.FLOAT, false, DISTORTION_BYTES, distortionOffset + 32);
                gl.vertexAttribPointer(7, 4, gl.FLOAT, false, DISTORTION_BYTES, distortionOffset + 48);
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
     * Put a texture into its unit.
     * @param {number} bind Index in _bindUnits
     * @private
     */
    _bind (bind) {
        const gl = this._gl;
        const unit = this._bindUnits[bind];
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, this._bindTextures[bind]);
        gl.bindSampler(unit, this._bindNearest[bind] ? this._nearestSampler : this._linearSampler);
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
        const info = this._getProgram(this._features | (units > 1 ? FEATURE_MANY_SKINS : 0));
        gl.useProgram(info.program);
        gl.uniformMatrix4fv(info.projection, false, projection);
        gl.uniform2f(info.stageSize, stageSize[0], stageSize[1]);
        if (info.units !== units) {
            // Units that aren't used could have no texture, or the one that we are drawing to.
            info.unitMap.fill(0);
            for (let i = 0; i < units; i++) {
                info.unitMap[i] = i;
            }
            gl.uniform1iv(info.skins, info.unitMap);
            info.units = units;
        }
        gl.bindVertexArray(this._vao);
        for (let i = 4; i <= 7; i++) {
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
     * Compiling shaders takes a while, so that happens in the background. Call this once per frame. The first call
     * starts it.
     * @returns {boolean} true if {@link draw} can be used.
     */
    isReady () {
        const main = this._programs.get(ALL_FEATURES);
        if (!main) {
            this._compile(ALL_FEATURES);
            return false;
        }
        for (const info of this._programs.values()) {
            if (!info.isReady && !info.hasFailed) {
                this._checkProgram(info);
            }
        }
        return main.isReady;
    }

    /**
     * Draw something invisible. Browsers and drivers do a part of the work for a new shader when it is used for the first
     * time (20 ms for ours on a laptop), so it is better if that happens before the project starts. Needs {@link isReady}.
     */
    warmUp () {
        this.isWarm = true;
        this._instances.fill(0, 0, INSTANCE_FLOATS);
        this._instanceCount = 1;
        this._features = ALL_FEATURES;
        // With only zeros in the matrix there is nothing on the screen, but the GPU has to try. Drawing zero instances does
        // not help.
        this.draw(new Float32Array(16), [1, 1]);
    }

    /**
     * @param {number} features Bitmask of FEATURE_*
     * @returns {object} The best program that is ready
     * @private
     */
    _getProgram (features) {
        const info = this._programs.get(features);
        if (info) {
            return info.isReady ? info : this._programs.get(ALL_FEATURES);
        }
        const uses = (this._uses.get(features) || 0) + 1;
        this._uses.set(features, uses);
        if (uses >= USES_BEFORE_COMPILING) {
            this._compile(features);
        }
        return this._programs.get(ALL_FEATURES);
    }

    /**
     * Find out if a program is ready.
     * @param {object} info A program from _programs that isn't ready
     * @private
     */
    _checkProgram (info) {
        const gl = this._gl;
        const {program} = info;
        const isDone = this._parallelCompile ?
            gl.getProgramParameter(program, this._parallelCompile.COMPLETION_STATUS_KHR) :
            ++info.framesWaited >= MAX_FRAMES_TO_WAIT;
        if (!isDone && !gl.isContextLost()) {
            return;
        }

        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            // Everything can also be drawn without this, so it's not a reason to stop.
            info.hasFailed = true;
            log.error('Could not compile batch shader', ...info.shaders.map(i => gl.getShaderInfoLog(i)));
            return;
        }
        info.projection = gl.getUniformLocation(program, 'u_projectionMatrix');
        info.stageSize = gl.getUniformLocation(program, 'u_stageSize');
        info.skins = gl.getUniformLocation(program, 'u_skins[0]');
        info.isReady = true;
    }

    /**
     * Start compiling a program.
     * @param {number} features Bitmask of FEATURE_*
     * @private
     */
    _compile (features) {
        const skinCount = (features & FEATURE_MANY_SKINS) === 0 ? 1 : MAX_UNITS;
        const cases = [];
        for (let i = 0; i < skinCount; i++) {
            cases.push(`case ${i}: return textureLod(u_skins[${i}], texCoord, 0.0);`);
        }
        const defines = [
            '#version 300 es',
            `#define SKIN_COUNT ${skinCount}`,
            ...FEATURE_NAMES.filter(i => (features & i[0]) !== 0).map(i => `#define ENABLE_${i[1]}`),
            ''
        ].join('\n');
        const fragmentShader = require('./shaders/batch.frag?raw').replace('SKIN_CASES', cases.join('\n'));

        const gl = this._gl;
        const compile = (type, source) => {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, defines + source);
            gl.compileShader(shader);
            return shader;
        };
        const shaders = [
            compile(gl.VERTEX_SHADER, require('./shaders/batch.vert?raw')),
            compile(gl.FRAGMENT_SHADER, fragmentShader)
        ];
        const program = gl.createProgram();
        shaders.forEach(i => gl.attachShader(program, i));
        // Don't ask for any result here because that would wait for it.
        gl.linkProgram(program);
        this._programs.set(features, {
            program,
            shaders,
            isReady: false,
            hasFailed: false,
            framesWaited: 0,
            projection: null,
            stageSize: null,
            skins: null,
            /** Which texture unit each sampler of the shader uses. All use 0 by default. */
            unitMap: new Int32Array(skinCount),
            /** For how many units unitMap was made. */
            units: 1
        });
    }
}

/** Number of texture units that can be changed. */
SpriteBatcher.MAX_UNITS = MAX_UNITS;

module.exports = SpriteBatcher;
