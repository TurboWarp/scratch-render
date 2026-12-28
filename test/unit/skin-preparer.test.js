const {test} = require('node:test');
const assert = require('node:assert/strict');

// Mock `window` and `document.createElement` for twgl.js.
const context = {canvas: {}, setTransform () {}, clearRect () {}, drawImage () {}};
context.canvas.getContext = () => context;
global.window = {};
global.document = {createElement: () => context.canvas};

const SkinPreparer = require('../../src/SkinPreparer');
const SVGSkin = require('../../src/SVGSkin');

const setup = count => {
    const drawn = [];
    const state = {isDone: false, textures: 0, time: 50};
    const gl = new Proxy({
        SIGNALED: 1,
        RGBA: 6408,
        UNSIGNED_BYTE: 5121,
        getSyncParameter: () => (state.isDone ? 1 : 0),
        isContextLost: () => false,
        createTexture: () => {
            state.textures++;
            return {};
        },
        deleteTexture: () => {
            state.textures--;
        }
    }, {get: (target, name) => (name in target ? target[name] : () => ({}))});
    const skins = Array.from({length: count}, (_, i) => Object.assign(Object.create(SVGSkin.prototype), {
        _svgImageLoaded: true,
        _svgImage: {naturalWidth: 10, naturalHeight: 10, complete: true},
        _largestMIPScale: 0,
        _size: [300, 10],
        drawSmall: () => drawn.push(i)
    }));
    const preparer = new SkinPreparer({gl, _allSkins: skins});
    const step = () => preparer.continue({timeRemaining: () => state.time});
    return {step, drawn, state, skins, gl};
};

test('waits for the GPU, then draws more at once', () => {
    const {step, drawn, state} = setup(12);
    assert.equal(step(), true);
    assert.equal(step(), true);
    assert.deepEqual(drawn, [0]);
    assert.equal(state.textures, 1);
    state.isDone = true;
    const counts = [];
    while (step()) counts.push(drawn.length);
    assert.deepEqual(counts, [3, 7, 11, 12]);
    assert.deepEqual(drawn, [...Array(12).keys()]);
    assert.equal(state.textures, 0);
});

test('draws one after another if the GPU needs long', t => {
    let time = 0;
    t.mock.method(performance, 'now', () => (time += 100));
    const {step, drawn, state} = setup(4);
    state.isDone = true;
    const counts = [];
    while (step()) counts.push(drawn.length);
    assert.deepEqual(counts, [1, 2, 3, 4]);
});

test('only draws SVGs that nothing has drawn, while there is time', () => {
    const {step, drawn, state, skins} = setup(5);
    state.isDone = true;
    skins[0]._largestMIPScale = 1;
    skins[1]._svgImage.naturalWidth = 0;
    skins[2]._svgImageLoaded = false;
    skins[3]._size = [0, 0];
    state.time = 1;
    assert.equal(step(), true);
    assert.deepEqual(drawn, []);
    state.time = 50;
    while (step());
    assert.deepEqual(drawn, [4]);
});

test('waits for images that are loading', () => {
    const {step, drawn, state, skins} = setup(3);
    state.isDone = true;
    skins[1]._svgImageLoaded = false;
    skins[1]._svgImage.complete = false;
    for (let i = 0; i < 5; i++) assert.equal(step(), true);
    assert.deepEqual(drawn, [0]);
    skins[1]._svgImageLoaded = true;
    skins[1]._svgImage.complete = true;
    while (step());
    assert.deepEqual(drawn, [0, 1, 2]);
});

test('starts with gradients', () => {
    const {drawn, state, skins, gl} = setup(5);
    state.isDone = true;
    skins[2].hasGradients = skins[4].hasGradients = true;
    const preparer = new SkinPreparer({gl, _allSkins: skins});
    while (preparer.continue({timeRemaining: () => 50}));
    assert.deepEqual(drawn, [2, 4, 0, 1, 3]);
});

test('does nothing with WebGL 1', () => {
    const {gl, skins, drawn} = setup(2);
    const preparer = new SkinPreparer({
        gl: new Proxy(gl, {get: (target, name) => (name === 'fenceSync' ? null : target[name])}),
        _allSkins: skins
    });
    assert.equal(preparer.continue({timeRemaining: () => 50}), false);
    assert.deepEqual(drawn, []);
});
