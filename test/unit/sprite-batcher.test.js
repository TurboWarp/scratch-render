const {test} = require('node:test');
const assert = require('node:assert/strict');

// Mock `window` and `document.createElement` for twgl.js.
global.window = {};
global.document = {
    createElement: () => ({getContext: () => {}})
};

const Drawable = require('../../src/Drawable');
const SpriteBatcher = require('../../src/SpriteBatcher');
const StampBuffer = require('../../src/StampBuffer');
const MockSkin = require('../fixtures/MockSkin');

const INSTANCE_FLOATS = 12;
const LINE_FLOATS = 10;

const setup = () => {
    // Every property of the context is a function that does nothing.
    const gl = new Proxy({}, {get: () => () => null});
    const renderer = {
        _xRight: 240,
        _yTop: 180,
        skinWasAltered: () => {},
        flushStampsOfSkin: () => {}
    };
    const batcher = new SpriteBatcher(gl);
    const stamps = new StampBuffer(new ArrayBuffer(100 * StampBuffer.STAMP_BYTES), 0, 100);
    const skins = [];
    const createDrawable = (size, center, texture = {}) => {
        const skin = new MockSkin(skins.length, renderer);
        skins.push(skin);
        skin.size = size;
        skin.rotationCenter = center;
        skin.getTexture = () => texture;
        const drawable = new Drawable(skins.length, renderer);
        drawable.skin = skin;
        return drawable;
    };
    const add = (lines = new Float32Array(0)) => {
        batcher.addStamps(stamps, lines, lines.length, skins, 480, 360, 1, () => {
            throw new Error('Did not expect to run out of space');
        });
    };
    const getInstance = i => Array.from(
        batcher._instances.subarray(i * INSTANCE_FLOATS, (i + 1) * INSTANCE_FLOATS)
    );
    return {batcher, stamps, createDrawable, add, getInstance};
};

test('uses the same matrix as Drawable', () => {
    const {stamps, createDrawable, add, getInstance, batcher} = setup();
    const expected = [];
    const drawable = createDrawable([33.3, 71], new Float32Array([12.7, -3]));
    for (const direction of [90, 0, -90, 180, 45, 12.345, -179.99]) {
        for (const scale of [[100, 100], [-100, 100], [33.3, 33.3], [212.1, 7]]) {
            drawable.updateDirection(direction);
            drawable.updateScale(scale);
            drawable.setPosition(12.4, -57.8);
            stamps.add(drawable, 0);
            const matrix = drawable.getUniforms().u_modelMatrix;
            expected.push([0, 1, 4, 5, 12, 13].map(i => matrix[i]));
        }
    }
    add();
    assert.equal(batcher._instanceCount, expected.length);
    assert.deepEqual(expected.map((_, i) => getInstance(i).slice(0, 6)), expected);
});

test('effects', () => {
    const {stamps, createDrawable, add, getInstance, batcher} = setup();
    const drawable = createDrawable([10, 10], [5, 5]);
    stamps.add(drawable, 0);
    drawable.updateEffect('ghost', 25);
    stamps.add(drawable, 0);
    drawable.updateEffect('ghost', 100);
    stamps.add(drawable, 0); // invisible
    drawable.updateEffect('ghost', 0);
    drawable.updateEffect('color', 50);
    stamps.add(drawable, 0);
    drawable.updateEffect('brightness', -50);
    stamps.add(drawable, 0);
    add();
    assert.equal(batcher._instanceCount, 4);
    assert.deepEqual([0, 1, 2, 3].map(i => getInstance(i).slice(7, 11)), [
        [0, 0, 0, 1],
        [0, 0, 0, 0.75],
        [1, 0.25, 0, 1],
        [3, 0.25, -0.5, 1]
    ]);
});

test('effects that change shapes', () => {
    const {stamps, createDrawable, add, getInstance, batcher} = setup();
    const drawable = createDrawable([10, 20], [5, 5]);
    stamps.add(drawable, 0);
    drawable.updateEffect('whirl', 180);
    drawable.updateEffect('ghost', 50);
    stamps.add(drawable, 0);
    drawable.updateEffect('fisheye', 50);
    drawable.updateEffect('pixelate', 20);
    drawable.updateEffect('mosaic', 30);
    drawable.updateEffect('color', 50);
    stamps.add(drawable, 0);
    add();
    batcher.addDrawable(drawable, {}, false, () => {});
    assert.deepEqual([0, 1, 2, 3].map(i => getInstance(i)[7]), [0, 8, 61, 61]);
    const getDistortion = i => Array.from(batcher._distortions.subarray(i * 14, (i * 14) + 6));
    const pi = Math.fround(Math.PI);
    assert.deepEqual(getDistortion(1), [1, -pi, 0, 1, 10, 20]);
    assert.deepEqual(getDistortion(2), [1.5, -pi, 2, 4, 10, 20]);
    assert.deepEqual(getDistortion(3), getDistortion(2));
});

test('clip rectangles', () => {
    const {stamps, createDrawable, add, getInstance, batcher} = setup();
    const drawable = createDrawable([10, 10], [5, 5]);
    stamps.add(drawable, 0, [225, 165, 255, 195]);
    stamps.add(drawable, 0);
    add();
    assert.deepEqual([0, 1].map(i => getInstance(i)[7]), [128, 0]);
    assert.deepEqual(Array.from(batcher._distortions.subarray(10, 14)), [225, 165, 255, 195]);
});

test('all texture units that the shader can read have a new texture before the first draw', () => {
    const calls = [];
    const gl = new Proxy({TEXTURE0: 0}, {
        get: (target, name) => (name in target ? target[name] : (...args) => {
            calls.push([name, ...args]);
            return null;
        })
    });
    const batcher = new SpriteBatcher(gl);
    // Shaders can't be loaded here.
    batcher._getProgram = () => ({units: 1, unitMap: new Int32Array(16)});

    const {stamps, createDrawable} = setup();
    const drawables = [createDrawable([10, 10], [5, 5], {name: 'A'}), createDrawable([10, 10], [5, 5], {name: 'B'})];
    const skins = drawables.map(i => i.skin);
    const lines = new Float32Array(2000 * LINE_FLOATS);
    stamps.add(drawables[0], 0);
    stamps.add(drawables[1], lines.length);
    batcher.addStamps(stamps, lines, lines.length, skins, 480, 360, 1, () => {});
    calls.length = 0;
    batcher.draw([], [480, 360], () => calls.push(['drawLines']));

    const names = calls.map(i => i[0]);
    const firstDraw = names.indexOf('drawArraysInstanced');
    const lineDraw = names.indexOf('drawLines');
    assert.ok(firstDraw !== -1 && firstDraw < lineDraw && lineDraw < names.lastIndexOf('drawArraysInstanced'));
    assert.deepEqual(Array.from(calls.find(i => i[0] === 'uniform1iv')[2]).slice(0, 3), [0, 1, 0]);
    let unit = -1;
    const textures = [];
    for (const [name, a, b] of calls.slice(0, firstDraw)) {
        if (name === 'activeTexture') unit = a;
        if (name === 'bindTexture') textures[unit] = b.name;
    }
    assert.deepEqual(textures, ['A', 'B']);
});

test('batches with only lines do not read old textures', () => {
    const calls = [];
    const gl = new Proxy({TEXTURE0: 0}, {
        get: (target, name) => (name in target ? target[name] : (...args) => {
            calls.push([name, ...args]);
            return name === 'createTexture' ? {name: 'empty'} : null;
        })
    });
    const batcher = new SpriteBatcher(gl);
    const program = {units: 1, unitMap: new Int32Array(16)};
    batcher._getProgram = () => program;
    const {stamps, createDrawable} = setup();
    const drawables = [createDrawable([10, 10], [5, 5]), createDrawable([10, 10], [5, 5])];
    const skins = drawables.map(i => i.skin);
    const lines = new Float32Array(LINE_FLOATS);
    drawables.forEach(i => stamps.add(i, 0));
    batcher.addStamps(stamps, lines, 0, skins, 480, 360, 1, () => {});
    batcher.draw([], [480, 360]);
    assert.deepEqual(Array.from(program.unitMap).slice(0, 3), [0, 1, 0]);

    // Now there is a line and a stamp outside of the stage.
    stamps.count = 0;
    drawables[0].setPosition(1000, 0);
    stamps.add(drawables[0], 0);
    calls.length = 0;
    batcher.addStamps(stamps, lines, lines.length, skins, 480, 360, 1, () => {});
    batcher.draw([], [480, 360]);
    assert.ok(calls.some(i => i[0] === 'drawArraysInstanced'));
    assert.deepEqual(Array.from(program.unitMap), new Array(16).fill(0));
    assert.deepEqual(calls.filter(i => i[0] === 'bindTexture').map(i => i[2].name), ['empty']);
});

test('skips stamps outside of the stage and with invalid positions', () => {
    const {stamps, createDrawable, add, batcher} = setup();
    const drawable = createDrawable([10, 10], [5, 5]);
    for (const [x, y] of [[246, 0], [0, -186], [NaN, 0], [Infinity, 0]]) {
        drawable.setPosition(x, y);
        stamps.add(drawable, 0);
    }
    add();
    assert.equal(batcher._instanceCount, 0);
    drawable.setPosition(244, -184);
    stamps.add(drawable, 0);
    add();
    assert.equal(batcher._instanceCount, 1);
});

test('keeps the order of stamps and lines', () => {
    const {stamps, createDrawable, add, getInstance, batcher} = setup();
    const lineCount = 1503;
    const lines = new Float32Array(lineCount * LINE_FLOATS);
    for (let i = 0; i < lineCount; i++) {
        lines[(i * LINE_FLOATS) + 6] = i;
    }
    const drawable = createDrawable([10, 10], [5, 5]);
    stamps.add(drawable, 1 * LINE_FLOATS);
    stamps.add(drawable, 1 * LINE_FLOATS);
    stamps.add(drawable, 2 * LINE_FLOATS);
    stamps.add(drawable, 1502 * LINE_FLOATS);
    add(lines);
    batcher._endSprites();

    const order = [];
    for (let i = 0; i < batcher._drawCount; i++) {
        const {isLines, start, end} = batcher._draws[i];
        if (isLines) {
            order.push(`lines ${start / LINE_FLOATS} to ${end / LINE_FLOATS}`);
        } else {
            for (let j = start; j < end; j++) {
                const instance = getInstance(j);
                order.push(instance[7] === -1 ? `line ${instance[0]}` : 'stamp');
            }
        }
    }
    assert.deepEqual(order, [
        'line 0', 'stamp', 'stamp', 'line 1', 'stamp', 'lines 2 to 1502', 'stamp', 'line 1502'
    ]);
});

test('replaces the least recently used texture when all units are taken', () => {
    const {stamps, createDrawable, add, getInstance, batcher} = setup();
    const drawables = [];
    for (let i = 0; i < 18; i++) {
        drawables.push(createDrawable([10, 10], [5, 5]));
    }
    // 0 to 15 fill all units. 16 needs a new draw call and replaces 0. 1 is still there. 17 replaces 2.
    const order = [...drawables.keys()].slice(0, 17).concat(1, 17, 1);
    for (const i of order) {
        stamps.add(drawables[i], 0);
    }
    add();
    batcher._endSprites();
    assert.deepEqual(
        batcher._draws.slice(0, batcher._drawCount).map(i => [i.start, i.end, i.bindEnd]),
        [[0, 16, 16], [16, 20, 18]]
    );
    assert.deepEqual([16, 17, 18, 19].map(i => getInstance(i)[6]), [0, 1, 2, 1]);
});

test('warmUp draws one invisible instance and leaves nothing behind', () => {
    const calls = [];
    const gl = new Proxy({}, {get: (_, name) => (...args) => {
        calls.push([name, ...args]);
        return null;
    }});
    const batcher = new SpriteBatcher(gl);
    batcher._compile = features => {
        batcher._programs.set(features, {isReady: true, projection: null, unitMap: new Int32Array(16), units: 1});
    };
    batcher.isReady();
    batcher.warmUp();
    assert.ok(batcher.isWarm);
    assert.deepEqual(calls.filter(i => i[0] === 'drawArraysInstanced').map(i => i[4]), [1]);
    assert.ok(calls.find(i => i[0] === 'uniformMatrix4fv')[3].every(i => i === 0));
    assert.equal(batcher._instanceCount, 0);
    assert.equal(batcher._features, 0);
});
