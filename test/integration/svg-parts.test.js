const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {describeEachBrowser} = require('../helper/browsers');
const runSVGParts = require('./svg-parts');

describeEachBrowser(context => {
    test('textures with only the visible part of a costume look the same', async () => {
        await context.page.goto(`file://${path.resolve(__dirname, 'index.html')}`);
        const results = await context.page.evaluate(`(${runSVGParts})(render.constructor)`);
        assert.ok(results.length > 0);
        for (const {name, usedPart, different, largest, errors, touching, differentAnswers} of results) {
            assert.equal(usedPart, !/^full|fisheye|pixelate/.test(name), name);
            // Rounding, twice with the color effect
            assert.ok(largest <= 2 && different <= 1000, `${name}: ${different} pixels, ${largest}`);
            assert.deepEqual(errors, [0, 0], name);
            assert.ok(touching > 0, name);
            assert.equal(differentAnswers, 0, name);
        }
    });
});
