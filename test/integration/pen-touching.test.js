const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {describeEachBrowser} = require('../helper/browsers');
const runPenTouching = require('./pen-touching');

describeEachBrowser(context => {
    test('touching color while sprites draw lines', async () => {
        await context.page.goto(`file://${path.resolve(__dirname, 'index.html')}`);
        const {questions, touching, incomplete, wrong} = await context.page.evaluate(
            `(${runPenTouching})(render.constructor, 60)`
        );
        assert.deepEqual(wrong, []);
        assert.ok(touching > questions / 20);
        assert.ok(incomplete > questions / 20);
    });
});
