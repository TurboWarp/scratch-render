const {test} = require('node:test');
const assert = require('node:assert/strict');

// Mock `window` and `document.createElement` for twgl.js.
global.window = {};
global.document = {
    createElement: () => ({getContext: () => {}})
};

const PenSkin = require('../../src/PenSkin');
const StampBuffer = require('../../src/StampBuffer');
const SVGSkin = require('../../src/SVGSkin');

const {SKIN, LINES_BEFORE, X} = StampBuffer.FIELDS;
const WORDS = StampBuffer.STAMP_BYTES / 4;
const LINE = 10;

/**
 * A pen layer that writes down what would be drawn.
 * @returns {{skin: object, drawn: Array<string>, finish: function(): void}}
 */
const setup = () => {
    const drawn = [];
    const skin = Object.assign(Object.create(PenSkin.prototype), {
        _renderer: {_allSkins: [{}, {}], _stampGeneration: 5, enterDrawRegion: () => {}},
        instancedRendering: true,
        attribute_index: 0,
        attribute_data: new Float32Array(163800),
        _stamps: null
    });
    const flush = () => {
        const stamps = skin._stamps;
        let line = 0;
        const drawLines = end => {
            for (; line < end; line += LINE) drawn.push(`line ${skin.attribute_data[line]}`);
        };
        for (let i = 0; i < (stamps ? stamps.count : 0); i++) {
            drawLines(stamps.i32[(i * WORDS) + LINES_BEFORE]);
            drawn.push(`stamp ${stamps.f32[(i * WORDS) + X]} of ${stamps.i32[(i * WORDS) + SKIN]}`);
        }
        drawLines(skin.attribute_index);
        skin.attribute_index = 0;
        if (stamps) stamps.count = 0;
    };
    skin._flushAll = flush;
    skin._flushLines = flush;
    return {skin, drawn, flush};
};

test('drawLinesAndStamps keeps the order', () => {
    let random = 1;
    const int = n => (random = (random * 16807) % 2147483647) % n;
    // The last ones don't fit into the buffers.
    for (const [count, stampChance] of [[1, 2], [3, 2], [50, 2], [50, 8], [50, 1], [9000, 2], [9000, 9], [30000, 1]]) {
        const {skin, drawn, flush} = setup();
        const expected = [];
        for (let part = 0; part < 3; part++) {
            const lines = new Float32Array(((count + 1) * LINE) + 7);
            const memory = new ArrayBuffer((count + 1) * StampBuffer.STAMP_BYTES);
            const i32 = new Int32Array(memory);
            const f32 = new Float32Array(memory);
            let lineCount = 0;
            let stampCount = 0;
            for (let i = 0; i < count; i++) {
                if (int(10) < stampChance) {
                    const word = (++stampCount) * WORDS;
                    i32[word + SKIN] = int(2);
                    i32[word + LINES_BEFORE] = lineCount * LINE;
                    f32[word + X] = i;
                    expected.push(`stamp ${i} of ${i32[word + SKIN]}`);
                } else {
                    lines[7 + (lineCount * LINE)] = i;
                    lineCount++;
                    expected.push(`line ${i}`);
                }
            }
            // Neither starts at the beginning of the memory.
            skin.drawLinesAndStamps(lines, 7, 7 + (lineCount * LINE), i32, WORDS, stampCount);
            if (stampCount > 100) {
                assert.deepEqual(skin._renderer._allSkins.map(i => i._stampGeneration), [5, 5]);
            }
        }
        flush();
        assert.deepEqual(drawn, expected);
    }
});

test('getTextureRange of SVGs is the same as hasTexture', () => {
    const scales = [0, 1e-9, 0.1, 5, 25, 25.001, 49, 50, 50.0001, 99.9, 100, 100.0001, 150, 200, 201, 700, 800, 801, 1e9];
    for (const levels of [[], [8], [0], [7, 8, 9], [6, 8], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], [11]]) {
        const skin = Object.assign(Object.create(SVGSkin.prototype), {
            _scaledMIPs: [],
            _parts: [],
            _maxTextureScale: 8
        });
        for (const level of levels) skin._scaledMIPs[level] = {};
        for (const scale of scales) {
            const range = skin.getTextureRange(scale);
            assert.equal(range !== null, skin.hasTexture(scale, 1e-9));
            if (range === null) continue;
            assert.ok(scale > range[0] && scale <= range[1]);
            for (const other of scales) {
                if (other > range[0] && other <= range[1]) assert.ok(skin.hasTexture(other, 0), `${other} ${levels}`);
            }
        }
        assert.equal(skin.getTextureRange(NaN), null);
    }
});
