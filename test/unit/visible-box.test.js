const {test} = require('node:test');
const assert = require('node:assert/strict');

const {getBoxOfPixels, distortBox} = require('../../src/VisibleBox');

test('getBoxOfPixels', () => {
    const data = new Uint8ClampedArray(20 * 10 * 4);
    assert.deepEqual(Array.from(getBoxOfPixels(data, 20, 10)), [0, 0, 0, 0]);
    data[(((4 * 20) + 5) * 4) + 3] = 1;
    data[(((6 * 20) + 12) * 4) + 3] = 255;
    // Pixels 5 to 12 and 4 to 6, with a pixel of margin
    assert.deepEqual(Array.from(getBoxOfPixels(data, 20, 10)), [4 / 20, 3 / 10, 14 / 20, 8 / 10].map(Math.fround));
    data[3] = 1;
    data[data.length - 1] = 1;
    assert.deepEqual(Array.from(getBoxOfPixels(data, 20, 10)), [0, 0, 1, 1]);
});

/**
 * The same as in sprite.frag
 * @param {number} x Texture coordinate of a pixel on the screen
 * @param {number} y Texture coordinate of a pixel on the screen
 * @param {number} fisheye u_fisheye
 * @param {number} whirl u_whirl
 * @returns {Array<number>} Texture coordinate where the skin is read
 */
const distortPoint = (x, y, fisheye, whirl) => {
    x -= 0.5;
    y -= 0.5;
    const factor = Math.max(1 - (Math.hypot(x, y) / 0.5), 0);
    const angle = whirl * factor * factor;
    [x, y] = [
        (Math.cos(angle) * x) + (Math.sin(angle) * y),
        (-Math.sin(angle) * x) + (Math.cos(angle) * y)
    ];
    x *= 2;
    y *= 2;
    const distance = Math.hypot(x, y);
    if (distance !== 0) {
        const newDistance = Math.pow(Math.min(distance, 1), fisheye) * Math.max(1, distance);
        x *= newDistance / distance;
        y *= newDistance / distance;
    }
    return [(x / 2) + 0.5, (y / 2) + 0.5];
};

test('distortBox contains everything that is visible', () => {
    let seed = 1;
    const random = () => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
    };
    const result = [0, 0, 0, 0];
    let smaller = 0;
    for (let i = 0; i < 3000; i++) {
        const xs = [random(), random()].sort((a, b) => a - b);
        const ys = [random(), random()].sort((a, b) => a - b);
        const box = new Float32Array([xs[0], ys[0], xs[1], ys[1]]);
        const fisheye = [1, 0, 0.1, 0.5, 0.9, 1.1, 2, 11][Math.floor(random() * 8)];
        const whirl = random() < 0.5 ? 0 : (random() * 10) - 5;
        distortBox(box, 0, fisheye, whirl, result);
        if ((result[2] - result[0]) * (result[3] - result[1]) < 0.8) smaller++;
        for (let j = 0; j < 100; j++) {
            const x = random();
            const y = random();
            const [readX, readY] = distortPoint(x, y, fisheye, whirl);
            const isVisible = readX > box[0] && readX < box[2] && readY > box[1] && readY < box[3];
            const isDrawn = x > result[0] && x < result[2] && y > result[1] && y < result[3];
            assert.ok(!isVisible || isDrawn, `${x}, ${y} of ${box} with ${fisheye}, ${whirl} is not in ${result}`);
        }
    }
    // Always returning everything would also pass.
    assert.ok(smaller > 500, `only ${smaller} were smaller`);
});
