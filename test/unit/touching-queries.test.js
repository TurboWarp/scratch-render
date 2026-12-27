const {test} = require('node:test');
const assert = require('node:assert/strict');

// Mock `window` and `document.createElement` for twgl.js.
global.window = {};
global.document = {
    createElement: () => ({getContext: () => {}})
};
class ImageData {
    constructor (width, height) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(width * height * 4);
    }
}
global.ImageData = ImageData;

const RenderWebGL = require('../../src/RenderWebGL');
const Drawable = require('../../src/Drawable');
const BitmapSkin = require('../../src/BitmapSkin');
const TouchingQueries = require('../../src/TouchingQueries');
const MockSkin = require('../fixtures/MockSkin');

/** More of these take longer, but find more. */
const SEEDS = +process.env.SEEDS || 60;
const FIRST_SEED = +process.env.FIRST_SEED || 1;

const EFFECTS = ['color', 'fisheye', 'whirl', 'pixelate', 'mosaic', 'brightness', 'ghost'];
const COLORS = [
    [255, 255, 255], [0, 0, 0], [255, 0, 0], [250, 3, 5], [0, 255, 0], [0, 0, 255], [128, 128, 128], [255, 255, 0]
];

/**
 * @param {number} seed
 * @returns {function(number): number} Makes random integers
 */
const createRandom = seed => {
    let state = (seed * 48271) % 2147483647;
    return max => {
        state = (state * 48271) % 2147483647;
        return Math.floor(state / 2147483647 * max);
    };
};

/**
 * Enough of a renderer for touching blocks. What the GPU does is replaced with something similar.
 */
class TestRenderer extends RenderWebGL {
    static create () {
        // The constructor needs WebGL
        const renderer = Object.create(TestRenderer.prototype);
        const original = {
            _allDrawables: [],
            _allSkins: [],
            _drawList: [],
            _debugCanvas: null,
            _backgroundColor4f: [1, 1, 1, 1],
            _backgroundColor3b: new Uint8ClampedArray([255, 255, 255]),
            _xLeft: -60,
            _xRight: 60,
            _yBottom: -45,
            _yTop: 45,
            _useGpuMode: RenderWebGL.UseGpuModes.Automatic,
            offscreenTouching: false,
            allowPrivateSkinAccess: true,
            changes: 0,
            _dirty: true
        };
        Object.assign(renderer, original);
        renderer._touchingQueries = new TouchingQueries(renderer);
        renderer._gl = {
            readPixels: (x, y, width, height, format, type, pixels) => renderer._readPixels(width, height, pixels)
        };
        renderer.gpuQuestions = 0;
        return renderer;
    }

    get gl () {
        return this._gl;
    }

    // The real limit would make this test slow.
    _getMaxPixelsForCPU () {
        return Math.min(super._getMaxPixelsForCPU(), 3000);
    }

    _isTouchingColorGpuStart (id, candidateIDs, bounds, color3b, mask3b) {
        // The real GPU does not need this.
        for (const i of [id, ...candidateIDs]) this._allDrawables[i].updateCPURenderAttributes();
        this._question = {id, candidateIDs, bounds: {...bounds}, mask3b};
        this.gpuQuestions++;
    }

    _readPixels (width, height, pixels) {
        const {id, candidateIDs, bounds, mask3b} = this._question;
        const layers = candidateIDs.map(i => ({drawable: this._allDrawables[i]})).reverse();
        const color = new Uint8ClampedArray(4);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const point = [bounds.left + x, bounds.bottom + y];
                const drawable = this._allDrawables[id];
                const own = Drawable.sampleColor4b(point, drawable, color);
                if (mask3b ? own[3] === 0 || Math.abs(own[0] - mask3b[0]) > 60 : !drawable.isTouching(point)) continue;
                pixels.set(this.sampleColor4b(point, layers, color), ((y * width) + x) * 4);
                // Something that only this path finds
                pixels[(((y * width) + x) * 4) + 2] ^= 16;
            }
        }
    }

    addSkin (width, height, pixels, SkinClass = BitmapSkin) {
        const skin = new SkinClass(this._allSkins.length, this);
        this._allSkins.push(skin);
        skin._texture = {};
        skin._costumeResolution = 1;
        const image = new ImageData(width, height);
        image.data.set(pixels);
        skin._silhouette.update(image);
        if (skin instanceof MockSkin) {
            skin.getTexture = () => skin._texture;
            skin.size = [width, height];
            skin.rotationCenter = [width / 2, height / 2];
        } else {
            skin._textureSize = [width, height];
            skin._rotationCenter[0] = width / 2;
            skin._rotationCenter[1] = height / 3;
        }
        skin.emitWasAltered();
        return skin;
    }

    addDrawable () {
        const drawable = new Drawable(this._allDrawables.length, this);
        this._allDrawables.push(drawable);
        this._drawList.push(drawable.id);
        return drawable;
    }
}

/**
 * @param {function(number): number} int
 * @returns {function(TestRenderer): any} Does the same to each renderer
 */
const randomChange = int => {
    const id = int(1000);
    const pick = list => list[int(list.length)];
    const change = func => renderer => func(renderer._allDrawables[id % renderer._allDrawables.length], renderer);
    switch (int(16)) {
    case 0:
    case 1:
    case 2:
    case 3:
    case 4: {
        const position = [int(140) - 70 + (int(3) / 3), int(110) - 55];
        return change(drawable => drawable.updatePosition(position));
    }
    case 5: {
        const direction = pick([90, 0, 180, int(360) - 180, 45]);
        return change(drawable => drawable.updateDirection(direction));
    }
    case 6: {
        const scale = pick([100, 100, 50, 200, int(300)]);
        const scales = [int(3) ? scale : -scale, scale];
        return change(drawable => drawable.updateScale(scales));
    }
    case 7: {
        const effect = pick(EFFECTS);
        const value = pick([0, 0, 0, 25, 50, 100, -100]);
        return change(drawable => drawable.updateEffect(effect, value));
    }
    case 8: {
        const visible = int(3) !== 0;
        return change(drawable => drawable.updateVisible(visible));
    }
    case 9: {
        const skin = int(1000);
        return change((drawable, renderer) => {
            drawable.skin = renderer._allSkins[skin % renderer._allSkins.length];
        });
    }
    case 10: {
        const to = int(1000);
        return change((drawable, renderer) => {
            const list = renderer._drawList;
            list.splice(list.indexOf(drawable.id), 1);
            list.splice(to % (list.length + 1), 0, drawable.id);
            renderer.dirty = true;
        });
    }
    case 11: {
        // Like the VM does for the edge block. Not exactly the right points, because those aren't either.
        const inset = int(4);
        return change(drawable => {
            if (!drawable.skin || !drawable.needsConvexHullPoints()) return;
            const [width, height] = drawable.skin.size;
            drawable.setConvexHullPoints([
                [inset, inset], [width - inset, inset], [width - inset, height - inset], [inset, height]
            ]);
        });
    }
    case 12: {
        const color = pick(COLORS);
        return renderer => {
            if (id % 3 === 0) renderer.setBackgroundColor(...color.map(i => i / 255));
        };
    }
    case 13:
        return renderer => {
            if (id % 4 === 0) renderer.offscreenTouching = id % 8 === 0;
            if (id % 4 === 1) renderer.setPrivateSkinAccess(id % 8 !== 1);
            if (id % 4 === 2) renderer.markSkinAsPrivate(id % 5);
        };
    case 14: {
        const color = pick(COLORS);
        return renderer => {
            // A costume is edited
            const skin = renderer._allSkins[id % renderer._allSkins.length];
            const image = new ImageData(skin._silhouette._width, skin._silhouette._height);
            for (let i = id % 7; i < image.width * image.height; i++) image.data.set([...color, 255], i * 4);
            skin._silhouette.update(image);
            skin.emitWasAltered();
        };
    }
    default: {
        const mode = pick(Object.values(RenderWebGL.UseGpuModes));
        return renderer => {
            if (id % 3 === 0) renderer.setUseGpuMode(mode);
        };
    }
    }
};

/**
 * @param {function(number): number} int
 * @returns {function(TestRenderer, string): boolean} A question for the function with that name
 */
const randomQuestion = int => {
    const id = int(1000);
    if (int(5) === 0) {
        const others = [int(100), int(100), int(100)].slice(int(3));
        return (renderer, suffix) => renderer[`isTouchingDrawables${suffix}`](
            id % renderer._allDrawables.length,
            // All of them is the default
            id % 5 === 0 ? renderer._drawList : others.map(i => i % renderer._allDrawables.length)
        );
    }
    const color = () => (int(4) ? COLORS[int(COLORS.length)] : [int(256), int(256), int(256)]);
    const color3b = color();
    const mask3b = int(3) ? null : color();
    return (renderer, suffix) => renderer[`isTouchingColor${suffix}`](
        id % renderer._allDrawables.length, color3b, mask3b
    );
};

RenderWebGL.prototype.isTouchingColorSlow = RenderWebGL.prototype._isTouchingColorSlow;
RenderWebGL.prototype.isTouchingDrawablesSlow = RenderWebGL.prototype._isTouchingDrawablesSlow;

test('same answers as the slow functions', () => {
    const counts = {true: 0, false: 0};
    let gpuQuestions = 0;
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
        const int = createRandom(seed);
        const quick = TestRenderer.create();
        const slow = TestRenderer.create();
        const both = func => {
            func(quick);
            func(slow);
        };
        for (let i = 3 + int(4); i > 0; i--) {
            const width = 1 + int(int(3) ? 60 : 4);
            const height = 1 + int(int(3) ? 50 : 4);
            const pixels = [];
            const first = COLORS[int(COLORS.length)];
            const second = COLORS[int(COLORS.length)];
            const kind = int(4);
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const isInside = kind === 0 || Math.hypot(x - (width / 2), y - (height / 2)) < width / 2;
                    const alpha = isInside ? [255, 255, 255, 128][kind] : 0;
                    pixels.push(...(x % (3 + kind) ? first : second), kind === 2 && int(20) === 0 ? 100 : alpha);
                }
            }
            const SkinClass = seed % 10 === 0 && i === 1 ? MockSkin : BitmapSkin;
            both(renderer => renderer.addSkin(width, height, pixels, SkinClass));
        }
        for (let i = 2 + int(6); i > 0; i--) {
            both(renderer => {
                renderer.addDrawable().skin = renderer._allSkins[(i * seed) % renderer._allSkins.length];
            });
        }
        for (let step = 0; step < 150; step++) {
            for (let i = int(3); i > 0; i--) both(randomChange(int));
            for (let i = 0; i < slow._allDrawables.length; i++) {
                assert.deepEqual(
                    {...quick._touchingQueries.getBounds(quick._allDrawables[i])},
                    {...slow._allDrawables[i].getFastBounds()}
                );
            }
            // Ask about the same drawable again and again
            const questions = [];
            for (let i = 1 + int(3); i > 0; i--) questions.push(randomQuestion(int));
            for (let i = int(6); i > 0; i--) questions.push(questions[int(questions.length)]);
            for (const question of questions) {
                const expected = question(slow, 'Slow');
                assert.equal(question(quick, ''), expected, `seed ${seed} step ${step}`);
                counts[expected]++;
            }
        }
        gpuQuestions += quick.gpuQuestions;
    }
    // Make sure that this actually tests something
    assert.ok(counts.true > SEEDS * 20, `${counts.true} are true`);
    assert.ok(counts.false > SEEDS * 20, `${counts.false} are false`);
    assert.ok(gpuQuestions > SEEDS, `${gpuQuestions} questions for the GPU`);
});
