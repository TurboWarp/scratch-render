/* global window, requestAnimationFrame */

const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {describeEachBrowser} = require('../helper/browsers');

/**
 * Runs in the browser. Like a project that isn't running: draw() is called for every frame, but nothing changes.
 * @param {boolean} warmUp Use the shader for batches for the first time after the stage is already visible
 * @returns {Promise<boolean>} true if the shader was used
 */
const drawFrames = async warmUp => {
    const renderer = window.render;
    const drawUntil = async isDone => {
        for (let i = 0; i < 500 && !isDone(i); i++) {
            renderer.draw();
            await new Promise(resolve => requestAnimationFrame(resolve));
        }
    };
    await drawUntil(() => renderer.spriteBatcher.isWarm);
    renderer.setBackgroundColor(1, 0, 0);
    renderer.dirty = true;
    await drawUntil(i => i === 3);
    if (warmUp) {
        renderer.spriteBatcher.isWarm = false;
        await drawUntil(i => i === 3);
    }
    return renderer.spriteBatcher.isWarm;
};

describeEachBrowser(context => {
    test('stage stays visible when the shader for batches is ready', async () => {
        const {page} = context;
        await page.goto(`file://${path.resolve(__dirname, 'index.html')}`);
        const screenshots = [];
        for (const warmUp of [false, true]) {
            assert.ok(await page.evaluate(`(${drawFrames})(${warmUp})`));
            screenshots.push(await page.locator('#test').screenshot());
        }
        assert.ok(screenshots[0].equals(screenshots[1]));
    });
});
