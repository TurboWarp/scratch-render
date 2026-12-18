const {describe, before, after} = require('node:test');
const playwright = require('playwright');

const BROWSER_NAMES = ['chromium', 'firefox', 'webkit'];

/**
 * Define the same suite once per browser. `context.page` is ready by the time tests or `before` hooks run.
 * @param {function({page: import('playwright').Page}): void} defineTests Defines the tests.
 */
const describeEachBrowser = defineTests => {
    for (const browserName of BROWSER_NAMES) {
        describe(browserName, () => {
            const context = {page: null};
            let browser = null;

            before(async () => {
                browser = await playwright[browserName].launch();
                context.page = await browser.newPage();
            });

            after(async () => {
                if (browser) await browser.close();
            });

            defineTests(context);
        });
    }
};

module.exports = {describeEachBrowser};
