const {test} = require('node:test');
const assert = require('node:assert/strict');

// Mock `window` and `document.createElement` for twgl.js.
global.window = {};
global.document = {
    createElement: () => ({getContext: () => {}})
};

const Drawable = require('../../src/Drawable');
const RenderWebGL = require('../../src/RenderWebGL');
const MockSkin = require('../fixtures/MockSkin');

const setup = ({size, center, scale = 100}) => {
    const renderer = {
        _xRight: 240,
        _yTop: 180,
        _allDrawables: [],
        skinWasAltered: () => renderer._allDrawables[0]._skinWasAltered()
    };
    const drawable = new Drawable(0, renderer);
    renderer._allDrawables.push(drawable);
    drawable.skin = new MockSkin(0, renderer);
    drawable.skin.size = size;
    drawable.skin.rotationCenter = center;
    drawable.updateScale([scale, Math.abs(scale)]);
    drawable._calculateTransform();
    return {renderer, drawable};
};

const getFencedPosition = (renderer, position) => (
    RenderWebGL.prototype.getFencedPositionOfDrawable.call(renderer, 0, position)
);

const DIRECTIONS = [-180, -135, -90, -45, -12.3, 0, 30, 45, 60, 90, 123.4];

test('_fenceReach', () => {
    const getReach = options => setup(options).drawable._fenceReach;
    // Center inside
    assert.equal(getReach({size: [200, 100], center: [100, 50]}), 34);
    assert.equal(getReach({size: [200, 100], center: [0, 0]}), -16);
    // Center outside
    assert.equal(getReach({size: [200, 100], center: [-3, 50]}), -19);
    assert.equal(getReach({size: [200, 100], center: [-3, -4]}), -21);
    // Small, so the center of the skin only needs to be on the stage
    assert.equal(getReach({size: [10, 10], center: [5, 5]}), -1);
    assert.equal(getReach({size: [10, 10], center: [4, 5]}), -2);
    // Empty
    assert.equal(getReach({size: [0, 0], center: [0, 0]}), -1);
    // Rounding margin grows with size
    assert.equal(getReach({size: [1e6, 1e6], center: [0, 0]}), -25);
});

test('infinite size is never fenced', () => {
    for (const size of [[0, 0], [10, 0], [10, 20]]) {
        for (const center of [[0, 0], [5, 10], [5, 3], [-50, 3]]) {
            const {renderer, drawable} = setup({size, center, scale: Infinity});
            assert.equal(drawable._fenceReach, Infinity);
            for (const direction of DIRECTIONS) {
                drawable.updateDirection(direction);
                assert.deepEqual(getFencedPosition(renderer, [1e9, -1e9]), [1e9, -1e9]);
                // Should still be fast after fencing sees the NaN bounds
                assert.equal(drawable.isProvablyUnfenced(1e9, -1e9), true);
            }
        }
    }
});

test('isProvablyUnfenced', () => {
    const {renderer, drawable} = setup({size: [10, 10], center: [5, 5]});
    assert.equal(drawable._fenceReach, -1);
    assert.equal(drawable.isProvablyUnfenced(-239, 179), true);
    assert.equal(drawable.isProvablyUnfenced(-239.1, 179), false);
    assert.equal(drawable.isProvablyUnfenced(-239, 179.1), false);
    assert.equal(drawable.isProvablyUnfenced(NaN, 0), false);
    assert.equal(drawable.isProvablyUnfenced(0, NaN), false);

    // Uses current stage size
    renderer._xRight = 320;
    assert.equal(drawable.isProvablyUnfenced(300, 0), true);
});

test('isProvablyUnfenced is false after changing size very far away', () => {
    for (const [x, y] of [[1e9, 0], [0, -1e9]]) {
        const {drawable} = setup({size: [100, 100], center: [50, 50]});
        drawable.setPosition(x, y);
        drawable.updateScale([50, 50]);
        drawable._calculateTransform();
        assert.equal(drawable.isProvablyUnfenced(0, 0), false);
    }
});

test('isProvablyUnfenced is false after a NaN position', () => {
    const {renderer, drawable} = setup({size: [200, 200], center: [0, 100]});
    drawable.setPosition(0, NaN);

    // NaN lets a normal size sprite get very far away
    assert.deepEqual(getFencedPosition(renderer, [2e9, 0]), [2e9, 0]);
    drawable.setPosition(2e9, 0);

    // This wouldn't be fenced if not for rounding errors
    assert.deepEqual(getFencedPosition(renderer, [224, 0]), [197, 0]);
    assert.equal(drawable.isProvablyUnfenced(224, 0), false);
    drawable.setPosition(197, 0);

    // Recovers now that the old position is normal again
    assert.deepEqual(getFencedPosition(renderer, [0, 0]), [0, 0]);
    assert.equal(drawable.isProvablyUnfenced(0, 0), true);
});

test('isProvablyUnfenced uses new scale, rotation center, and skin immediately', () => {
    const changes = {
        scale: [drawable => drawable.updateScale([1000, 1000]), 34],
        rotationCenter: [drawable => {
            drawable.skin.rotationCenter = [1, 1];
        }, -9],
        skin: [drawable => {
            const skin = new MockSkin(1, drawable._renderer);
            skin.size = [100, 100];
            skin.rotationCenter = [50, 50];
            drawable.skin = skin;
        }, 34]
    };
    for (const [name, [change, expectedReach]] of Object.entries(changes)) {
        const {drawable} = setup({size: [10, 10], center: [5, 5]});
        assert.equal(drawable._fenceReach, -1, name);
        change(drawable);
        assert.equal(drawable.isProvablyUnfenced(240 + expectedReach, 0), true, name);
        assert.equal(drawable.isProvablyUnfenced(240 + expectedReach + 0.1, 0), false, name);
        assert.equal(drawable._fenceReach, expectedReach, name);
    }
});

test('provably unfenced positions are not changed by fencing', () => {
    const sizes = [0, 1, 5, 31, 93, 480];
    const centers = [-1, 0, 0.3, 0.5, 1, 1.7];
    for (const width of sizes) {
        for (const height of sizes) {
            for (const centerX of centers) {
                for (const centerY of centers) {
                    for (const scale of [-100, 13.7, 254, 1e24]) {
                        const {renderer, drawable} = setup({
                            size: [width, height],
                            center: [width * centerX, height * centerY],
                            scale
                        });
                        // Furthest corner that is still provably unfenced
                        const x = renderer._xRight + drawable._fenceReach;
                        const y = renderer._yTop + drawable._fenceReach;
                        if (x < 0 || y < 0) {
                            // Center is so far outside that nowhere is provably unfenced
                            continue;
                        }
                        assert.equal(drawable.isProvablyUnfenced(x, y), true);
                        for (const direction of DIRECTIONS) {
                            drawable.updateDirection(direction);
                            assert.deepEqual(getFencedPosition(renderer, [x, y]), [x, y]);
                            assert.deepEqual(getFencedPosition(renderer, [-x, -y]), [-x, -y]);
                        }
                    }
                }
            }
        }
    }
});
