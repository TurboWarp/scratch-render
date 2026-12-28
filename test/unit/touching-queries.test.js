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
    switch (int(17)) {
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
    case 15: {
        const color = [...pick(COLORS), pick([0, 255])];
        const size = 1 + int(9);
        const kind = int(5);
        const isReplaced = int(2) === 0;
        return change(drawable => {
            const {skin} = drawable;
            if (id % 2 === 0) {
                // The silhouette changes, but nothing else does. Videos can do this.
                const image = new ImageData(size, size);
                for (let i = 0; i < size * size; i++) image.data.set(color, i * 4);
                skin._silhouette.update(image);
                return;
            }
            // Extensions can replace anything.
            const red = (position, dst) => {
                dst[0] = dst[3] = 255;
                dst[1] = dst[2] = 0;
                return dst;
            };
            const [object, name, replacement] = [
                [skin, 'isTouchingNearest', () => false],
                [skin, 'isTouchingLinear', () => true],
                [skin._silhouette, 'colorAtNearest', red],
                [drawable, '_isTouchingNearest', () => true],
                [skin, 'useNearest', () => false]
            ][kind];
            if (isReplaced) object[name] = replacement;
            else delete object[name];
        });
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

/**
 * Add random skins and drawables.
 * @param {number} seed
 * @param {function(number): number} int
 * @param {function(function(TestRenderer): void): void} both Runs something for each renderer
 */
const fillStage = (seed, int, both) => {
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
};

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
        fillStage(seed, int, both);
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

/** A small green drawable in front of a red one, and somebody who remembers the answer like the VM does. */
const setupListener = () => {
    const renderer = TestRenderer.create();
    const fill = (size, color) => new Array(size * size).fill([...color, 255]).flat();
    const small = renderer.addDrawable();
    small.skin = renderer.addSkin(4, 4, fill(4, [0, 255, 0]));
    const large = renderer.addDrawable();
    large.skin = renderer.addSkin(8, 8, fill(8, [255, 0, 0]));
    let isValid = false;
    renderer.setTouchingListener({
        forget: () => {
            isValid = false;
        }
    }, length => new Uint16Array(length));
    const ask = () => {
        const answer = renderer.isTouchingColor(0, [255, 0, 0]);
        assert.equal(answer, renderer._isTouchingColorSlow(0, [255, 0, 0]));
        isValid = renderer.getTouchingState(0) !== null;
        return answer;
    };
    return {renderer, small, large, ask, isValid: () => isValid};
};

test('masks have the same answers after the drawable moves', () => {
    let questions = 0;
    let touching = 0;
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
        const int = createRandom(seed);
        const renderer = TestRenderer.create();
        fillStage(seed, int, func => func(renderer));
        let state = 0;
        renderer.setTouchingListener({
            forget: () => {
                state++;
            }
        }, length => new Uint16Array(length));
        const count = renderer._allDrawables.length;
        for (let i = 0; i < 40; i++) {
            const own = int(count);
            const drawable = renderer._allDrawables[own];
            const others = [int(count), int(count), int(count)].slice(int(3)).filter(id => id !== own);
            if (int(2)) {
                randomChange(int)(renderer);
                renderer.noteForeignCode();
            }
            renderer.isTouchingDrawables(own, others);
            const result = renderer.offscreenTouching ? null : renderer.getTouchingMask(own);
            if (result === null) continue;
            const {shape, mask} = result;
            const bounds = mask.getBounds();
            const {version} = mask;
            for (let j = 0; j < 5; j++) {
                drawable.updatePosition([int(140) - 70 + (int(3) / 3), int(110) - 55]);
                const before = state;
                const expected = renderer._isTouchingDrawablesSlow(own, others);
                shape.prepare();
                const place = {};
                shape.getBounds(place);
                const clamp = (value, edge) => Math.max(-edge, Math.min(edge, value));
                const left = Math.floor(clamp(place.left, 60));
                const right = Math.ceil(clamp(place.right, 60));
                const bottom = Math.floor(clamp(place.bottom, 45));
                const top = Math.ceil(clamp(place.top, 45));
                let answer = false;
                for (let y = bottom; y <= top && left !== right && bottom !== top; y++) {
                    for (let x = left; x <= right; x++) {
                        const pixel = mask.look(x, y);
                        if (pixel === 1 || !shape.isTouching(x, y)) continue;
                        if (pixel === 2) {
                            answer = true;
                            assert.ok(x >= bounds.left && x <= bounds.right && y >= bounds.bottom && y <= bounds.top);
                        } else if (answer === false) {
                            answer = null;
                        }
                    }
                }
                if (answer !== null) assert.equal(answer, expected, `seed ${seed}, step ${i}`);
                // Looking at pixels isn't a change.
                assert.equal(state, before);
                assert.equal(mask.version, version);
                questions++;
                if (answer) touching++;
            }
        }
    }
    assert.ok(questions > SEEDS * 5 && touching > questions / 20, `${touching} of ${questions}`);
});

test('effects that change the shape forget the convex hull even if they stay 0', () => {
    const {small} = setupListener();
    const points = [[0, 0], [4, 0], [4, 4]];
    for (const [effect, isForgotten] of [['ghost', false], ['color', false], ['whirl', true], ['fisheye', true]]) {
        small.setConvexHullPoints(points);
        assert.equal(small.needsConvexHullPoints(), false);
        small.updateEffect(effect, 0);
        assert.equal(small.needsConvexHullPoints(), isForgotten, effect);
    }
});

test('settings make listeners forget', () => {
    const {renderer, ask, isValid} = setupListener();
    renderer.markSkinAsPrivate(1);
    assert.equal(ask(), true);
    assert.equal(isValid(), true);
    renderer.setPrivateSkinAccess(false);
    assert.equal(isValid(), false);
    assert.equal(ask(), false);
    assert.equal(isValid(), true);
    renderer.allowPrivateSkinAccess = true;
    assert.equal(isValid(), false);
    assert.equal(ask(), true);

    renderer.offscreenTouching = true;
    assert.equal(isValid(), false);
    ask();
    assert.equal(isValid(), true);
    assert.equal(renderer.getTouchingState(0).isClamped, false);
    renderer.offscreenTouching = false;
    assert.equal(isValid(), false);
    ask();
    assert.equal(isValid(), true);
    assert.equal(renderer.getTouchingState(0).isClamped, true);
    renderer.setUseGpuMode(RenderWebGL.UseGpuModes.ForceCPU);
    assert.equal(isValid(), false);
});

test('silhouettes that change make listeners forget', () => {
    for (const name of ['small', 'large']) {
        const setup = setupListener();
        assert.equal(setup.ask(), true);
        assert.equal(setup.isValid(), true);
        // Without telling the drawable, like when an SVG is drawn in a larger size
        setup[name].skin._silhouette.update(new ImageData(16, 16));
        assert.equal(setup.isValid(), false);
        assert.equal(setup.ask(), false);
        assert.equal(setup.isValid(), true);
    }
});

test('replaced methods are used', () => {
    const {renderer, small, large, ask, isValid} = setupListener();
    const isTouching = () => {
        const answer = renderer.isTouchingDrawables(0, [1]);
        assert.equal(answer, renderer._isTouchingDrawablesSlow(0, [1]));
        return answer;
    };
    const transparent = (position, dst) => dst.fill(0);
    assert.equal(isTouching(), true);
    assert.equal(ask(), true);
    for (const [object, name, replacement] of [
        [small.skin, 'isTouchingNearest', () => false],
        [small, '_isTouchingNearest', () => false],
        [small.skin._silhouette, 'isTouchingNearest', () => false],
        [large.skin, 'isTouchingNearest', () => false],
        [BitmapSkin.prototype, 'isTouchingNearest', () => false],
        [large.skin._silhouette, 'colorAtNearest', transparent],
        [Drawable, 'sampleColor4b', (position, drawable, dst) => dst.fill(0)],
        [renderer, '_candidatesTouching', () => []]
    ]) {
        const isOwn = Object.prototype.hasOwnProperty.call(object, name);
        const original = object[name];
        object[name] = replacement;
        renderer.noteForeignCode();
        assert.equal(isValid(), false);
        const answers = [isTouching(), ask()];
        assert.ok(answers.includes(false), name);
        assert.equal(isValid(), false, name);
        if (isOwn) object[name] = original;
        else delete object[name];
        renderer.noteForeignCode();
        assert.equal(isTouching(), true);
        assert.equal(ask(), true);
        assert.equal(isValid(), true, name);
    }
});

test('methods that were replaced between two tasks are noticed', async () => {
    const {large, ask} = setupListener();
    assert.equal(ask(), true);
    await Promise.resolve();
    large.skin._silhouette.colorAtNearest = (position, dst) => dst.fill(0);
    assert.equal(ask(), false);
});

test('stage with the same number of pixels in other rows', () => {
    const {renderer, small, large} = setupListener();
    const isTouching = () => {
        const answer = renderer.isTouchingDrawables(0, [1]);
        assert.equal(answer, renderer._isTouchingDrawablesSlow(0, [1]));
        return answer;
    };
    const lookEverywhere = (right, top) => {
        for (let y = -top; y <= top; y += 3) {
            for (let x = -right; x <= right; x += 3) {
                small.setPosition(x, y);
                isTouching();
            }
        }
    };
    // Nothing is anywhere
    large.updateScale([1500, 1100]);
    large.skin._silhouette.update(new ImageData(8, 8));
    lookEverywhere(60, 45);
    [renderer._xLeft, renderer._xRight, renderer._yBottom, renderer._yTop] = [-45, 45, -60, 60];
    renderer.dirty = true;
    const image = new ImageData(8, 8);
    image.data.fill(255);
    large.skin._silhouette.update(image);
    large.updateScale([100, 100]);
    large.setPosition(0, 36);
    lookEverywhere(45, 60);
    small.setPosition(0, 36);
    assert.equal(isTouching(), true);
});

test('questions about other drawables make listeners forget', () => {
    const {renderer, small, large, ask, isValid} = setupListener();
    small.updateVisible(true);
    large.updateVisible(true);
    const askLarge = () => renderer.isTouchingColor(large.id, [0, 0, 0], [255, 0, 0]);
    askLarge();
    ask();
    ask();
    assert.equal(isValid(), true);
    // The colors were without the small one, but now they are without the large one.
    askLarge();
    assert.equal(isValid(), false);
});

test('others can calculate the bounds from the convex hull', () => {
    let known = 0;
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
        const int = createRandom(seed);
        const renderer = TestRenderer.create();
        for (let i = 0; i < 3; i++) {
            const width = 1 + int(20);
            const height = 1 + int(20);
            const pixels = Array.from({length: width * height}, () => (
                int(3) ? [0, 0, 0, 0] : [...COLORS[int(COLORS.length)], 255]
            ));
            renderer.addSkin(width, height, pixels.flat());
        }
        const drawables = [0, 1, 2].map(i => {
            const drawable = renderer.addDrawable();
            drawable.skin = renderer._allSkins[i];
            drawable.hull = null;
            drawable.fenceReachListener = {
                onPositionChanged: () => {}, onDirectionChanged: () => {}, onFenceReachChanged: () => {},
                onStampChanged: () => {},
                onHullChanged: () => {
                    drawable.hull = null;
                }
            };
            return drawable;
        });
        for (let step = 0; step < 150; step++) {
            randomChange(int)(renderer);
            const drawable = drawables[int(3)];
            if (int(2)) {
                renderer.getBounds(drawable.id);
                drawable.hull = renderer.getHull(drawable.id);
            }
            for (const {hull, id, skin, _position: position, _scale: scale, _direction: direction} of drawables) {
                // Nothing told us that it is outdated.
                if (hull === null) continue;
                assert.equal(renderer.getHull(id) || hull, hull);
                const angle = (270 - direction) * Math.PI / 180;
                const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
                const [width, height] = skin.size;
                const [centerX, centerY] = skin.rotationCenter;
                const points = hull.map(point => {
                    const x = (centerX - point[0] - 0.5) * scale[0] / 100;
                    const y = (point[1] + 0.5 - centerY) * scale[1] / 100;
                    return [position[0] + (x * cos) - (y * sin), position[1] + (x * sin) + (y * cos)];
                });
                const actual = renderer.getBounds(id);
                const margin = 0.01 + (1e-5 * (width + height) * Math.abs(scale[1]));
                const expectNear = (a, b) => assert.ok(Math.abs(a - b) < margin, `seed ${seed}, step ${step}: ${a}, ${b}`);
                expectNear(actual.left, Math.min(...points.map(i => i[0])));
                expectNear(actual.right, Math.max(...points.map(i => i[0])));
                expectNear(actual.bottom, Math.min(...points.map(i => i[1])));
                expectNear(actual.top, Math.max(...points.map(i => i[1])));
                known++;
            }
        }
    }
    assert.ok(known > SEEDS * 50, `${known}`);
});

test('replaced methods hide the convex hull', () => {
    const {renderer} = setupListener();
    renderer.getBounds(0);
    assert.ok(Array.isArray(renderer.getHull(0)));
    for (const [object, name] of [
        [renderer, 'getBounds'], [Drawable.prototype, 'getFastBounds'], [Drawable.prototype, '_calculateTransform']
    ]) {
        const isOwn = Object.prototype.hasOwnProperty.call(object, name);
        const original = object[name];
        object[name] = function (...args) {
            return original.apply(this, args);
        };
        assert.equal(renderer.hasNormalBounds(), false);
        assert.equal(renderer.getHull(0), null);
        if (isOwn) object[name] = original;
        else delete object[name];
        assert.equal(renderer.hasNormalBounds(), true);
    }
    renderer._allDrawables[0].updateVisible(false);
    assert.equal(renderer.getHull(0), null);
});
