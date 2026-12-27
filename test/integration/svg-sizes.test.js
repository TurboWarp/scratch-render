const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {describeEachBrowser} = require('../helper/browsers');
const runSVGSizes = require('./svg-sizes');

describeEachBrowser(context => {
    test('smaller sizes of an SVG do not need or change the silhouette', async () => {
        await context.page.goto(`file://${path.resolve(__dirname, 'index.html')}`);
        const results = await context.page.evaluate(`(${runSVGSizes})(render.constructor)`);
        assert.equal(results.length, 6);
        for (const result of results) {
            assert.deepEqual(result, {readsBefore: 0, reads: 1, width: 160, touching: [true, true, false]});
        }
    });
});
