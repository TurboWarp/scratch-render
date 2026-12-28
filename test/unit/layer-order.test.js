const {test} = require('node:test');
const assert = require('node:assert/strict');

// Mock `window` and `document.createElement` for twgl.js.
global.window = {};
global.document = {
    createElement: () => ({getContext: () => {}})
};

const RenderWebGL = require('../../src/RenderWebGL');

/** The simplest way to do this. The new index is returned. */
const moveSlowly = (list, start, end, id, order, isRelative) => {
    const oldIndex = list.indexOf(id, start);
    if (oldIndex === -1 || oldIndex >= end) return null;
    if (order === 0) return oldIndex;
    list.splice(oldIndex, 1);
    const newIndex = Math.min(Math.max(isRelative ? order + oldIndex : order, start), end);
    list.splice(newIndex, 0, id);
    return newIndex;
};

const createRenderer = (groups, counts) => {
    const renderer = Object.create(RenderWebGL.prototype);
    renderer._groupOrdering = groups;
    renderer._layerGroups = {};
    renderer._drawList = [];
    groups.forEach((name, groupIndex) => {
        renderer._layerGroups[name] = {groupIndex, drawListOffset: renderer._drawList.length};
        for (let i = 0; i < counts[groupIndex]; i++) renderer._drawList.push(renderer._drawList.length * 3);
    });
    return renderer;
};

const ORDERS = [Infinity, -Infinity, 0, 1, 2, 5, -1, -3, 1.5, 100];

test('changing the order of drawables', () => {
    for (const counts of [[1, 1, 6], [1, 0, 1], [2, 4, 3], [0, 0, 5]]) {
        const renderer = createRenderer(['background', 'pen', 'sprite'], counts);
        for (const group of ['sprite', 'pen']) {
            const start = renderer._layerGroups[group].drawListOffset;
            const end = renderer._endIndexForKnownLayerGroup(renderer._layerGroups[group]);
            for (let i = 0; i < 1000; i++) {
                const id = ((i * 7919) % 12) * 3;
                const order = ORDERS[(i * 31 + (i >> 3)) % ORDERS.length];
                const isRelative = i % 3 === 0;
                const before = renderer._drawList.slice();
                const expected = before.slice();
                const newIndex = moveSlowly(expected, start, end, id, order, isRelative);
                renderer.dirty = false;
                assert.equal(renderer.setDrawableOrder(id, order, group, isRelative), newIndex);
                assert.deepEqual(renderer._drawList, expected);
                const isChanged = expected.some((value, index) => value !== before[index]);
                if (isChanged || order !== 1.5) assert.equal(renderer.dirty, isChanged);
            }
        }
    }
});
