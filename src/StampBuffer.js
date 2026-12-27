/**
 * @fileoverview
 * Stamps that are waiting to be drawn onto the pen layer.
 *
 * The buffer is plain memory without any objects in it, so that something other than JavaScript could write it: a
 * WebAssembly version of the stamp block can append records to its own memory, and SpriteBatcher#addStamps can read them
 * from there through a StampBuffer that views the same memory.
 *
 * Each stamp is STAMP_BYTES long, starts at a multiple of 8, and is little endian (like typed arrays on every
 * platform with WebGL):
 *
 * | Byte | Type | Name          | Meaning
 * | ---- | ---- | ------------- | -------
 * | 0    | i32  | SKIN          | ID of the skin
 * | 4    | i32  | LINES_BEFORE  | How much of the buffer of pen lines (in floats, PenSkin#attribute_index) was used
 * | 8    | f64  | DIRECTION     | Direction as in Drawable#_direction, so after applying the rotation style
 * | 16   | f32  | X             | Position as in Drawable#_position: rounded to integers, unless high quality pen is on
 * | 20   | f32  | Y             |
 * | 24   | f32  | SCALE_X       | Scale in percent as in Drawable#_scale. Negative if flipped by the rotation style
 * | 28   | f32  | SCALE_Y       |
 * | 32   | i32  | EFFECTS       | Bitmask of ShaderManager.EFFECT_INFO. Other bits are not possible
 * | 36   | f32  | COLOR         | Values for the shader, after the converters of ShaderManager.EFFECT_INFO.
 * | 40   | f32  | BRIGHTNESS    | Ignored if their bit in EFFECTS is not set, but see below.
 * | 44   | f32  | GHOST         |
 * | 48   | f32  | FISHEYE       |
 * | 52   | f32  | WHIRL         |
 * | 56   | f32  | PIXELATE      |
 * | 60   | f32  | MOSAIC        |
 * | 64   | f32  | CLIP_LEFT     | Nothing outside of this rectangle is drawn. All 0 if there is no such limit.
 * | 68   | f32  | CLIP_BOTTOM   | In pixels of the pen layer's framebuffer. See RenderWebGL#_getStampClip
 * | 72   | f32  | CLIP_RIGHT    |
 * | 76   | f32  | CLIP_TOP      |
 *
 * Order: stamps are drawn in the order of the buffer. A stamp is drawn after the pen lines before LINES_BEFORE and before
 * the other ones, so drawing lines doesn't need to know about stamps. Lines have the format of PenSkin#attribute_data.
 *
 * Rules for whoever writes records:
 * - PenSkin compares the bytes of records with those of the previous frame to find out if it has to draw anything. Unused
 *   parts should always have the same value.
 * - Every change of the pen layer sets RenderWebGL#dirty. PenSkin#clear can wait like stamps do.
 * - Everything that reads or changes the pen layer or a skin in the buffer has to draw the buffer first. That is what
 *   leaving the draw region of the pen lines does.
 * - Records don't check anything. Only add stamps that PenSkin#canBatchStamp would allow.
 * - If Drawable#needsConvexHullPoints is false, the stamp may need a clip rectangle. Use RenderWebGL#penStamp for these.
 * - If Skin#hasTexture is false for the scale, use RenderWebGL#penStamp instead of writing a record. It creates the
 *   texture right away. When that happens has an effect on the silhouette of SVGSkin, which touching blocks use.
 */

const ShaderManager = require('./ShaderManager');

const STAMP_BYTES = 80;

// Indexes in 32-bit words, except DIRECTION in 64-bit words.
const SKIN = 0;
const LINES_BEFORE = 1;
const DIRECTION = 1;
const X = 4;
const Y = 5;
const SCALE_X = 6;
const SCALE_Y = 7;
const EFFECTS = 8;
const COLOR = 9;
const BRIGHTNESS = 10;
const GHOST = 11;
const FISHEYE = 12;
const WHIRL = 13;
const PIXELATE = 14;
const MOSAIC = 15;
const CLIP_LEFT = 16;
const CLIP_BOTTOM = 17;
const CLIP_RIGHT = 18;
const CLIP_TOP = 19;

/** Extensions can add more effects. Those can't be batched. */
const BATCHED_EFFECTS = Object.values(ShaderManager.EFFECT_INFO).reduce((mask, effect) => mask | effect.mask, 0);

class StampBuffer {
    /**
     * @param {ArrayBuffer} buffer memory with the records
     * @param {number} byteOffset where the first record starts
     * @param {number} capacity maximum number of records
     */
    constructor (buffer, byteOffset, capacity) {
        this.capacity = capacity;
        this.count = 0;
        this.i32 = new Int32Array(buffer, byteOffset, capacity * STAMP_BYTES / 4);
        this.f32 = new Float32Array(buffer, byteOffset, capacity * STAMP_BYTES / 4);
        this.f64 = new Float64Array(buffer, byteOffset, capacity * STAMP_BYTES / 8);
    }

    /**
     * Add a stamp of a drawable. The caller has to make sure that there is space.
     * @param {Drawable} drawable The drawable to stamp the way it looks right now.
     * @param {number} linesBefore See above.
     * @param {Array<number>|null} [clip] CLIP_LEFT, CLIP_BOTTOM, CLIP_RIGHT, CLIP_TOP
     */
    add (drawable, linesBefore, clip = null) {
        const index = this.count++;
        const word = index * (STAMP_BYTES / 4);
        const {i32, f32} = this;
        const position = drawable._position;
        const scale = drawable._scale;
        const effects = drawable.enabledEffects;
        const uniforms = drawable._uniforms;
        i32[word + SKIN] = drawable._skin._id;
        i32[word + LINES_BEFORE] = linesBefore;
        this.f64[(index * (STAMP_BYTES / 8)) + DIRECTION] = drawable._direction;
        f32[word + X] = position[0];
        f32[word + Y] = position[1];
        f32[word + SCALE_X] = scale[0];
        f32[word + SCALE_Y] = scale[1];
        i32[word + EFFECTS] = effects;
        f32[word + COLOR] = uniforms.u_color;
        f32[word + BRIGHTNESS] = uniforms.u_brightness;
        f32[word + GHOST] = uniforms.u_ghost;
        f32[word + FISHEYE] = uniforms.u_fisheye;
        f32[word + WHIRL] = uniforms.u_whirl;
        f32[word + PIXELATE] = uniforms.u_pixelate;
        f32[word + MOSAIC] = uniforms.u_mosaic;
        f32[word + CLIP_LEFT] = clip === null ? 0 : clip[0];
        f32[word + CLIP_BOTTOM] = clip === null ? 0 : clip[1];
        f32[word + CLIP_RIGHT] = clip === null ? 0 : clip[2];
        f32[word + CLIP_TOP] = clip === null ? 0 : clip[3];
    }
}

StampBuffer.STAMP_BYTES = STAMP_BYTES;
StampBuffer.BATCHED_EFFECTS = BATCHED_EFFECTS;
StampBuffer.FIELDS = {
    SKIN, LINES_BEFORE, DIRECTION, X, Y, SCALE_X, SCALE_Y, EFFECTS, COLOR, BRIGHTNESS, GHOST, FISHEYE, WHIRL, PIXELATE,
    MOSAIC, CLIP_LEFT, CLIP_BOTTOM, CLIP_RIGHT, CLIP_TOP
};

module.exports = StampBuffer;
