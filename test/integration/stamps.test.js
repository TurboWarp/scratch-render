const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {describeEachBrowser} = require('../helper/browsers');
const runStampScenarios = require('./stamp-scenarios');

describeEachBrowser(context => {
    test('stamps look the same with and without batches', async () => {
        await context.page.goto(`file://${path.resolve(__dirname, 'index.html')}`);
        const results = await context.page.evaluate(`(${runStampScenarios})(render.constructor)`);
        assert.ok(results.length > 0);
        for (const {name, differentPixels, errors, other, expectedOther} of results) {
            assert.equal(differentPixels, 0, name);
            assert.deepEqual(errors, [0, 0], name);
            assert.deepEqual(other, expectedOther, name);
        }
        assert.equal(results.find(i => i.name === 'tight bounds, 1000%').other, 30 * 30);
    });
});
