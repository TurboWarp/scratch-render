const {describe, before, after} = require('node:test');
const playwright = require('playwright');

const BROWSER_NAMES = ['chromium', 'firefox', 'webkit'];

/**
 * @param {string} browserName Name of the browser.
 * @returns {boolean} Whether to run the browser headless.
 */
const shouldRunHeadless = browserName => {
    // Headless Firefox can't create a WebGL context on Linux, but a normal window can, even in a virtual display like
    // xvfb. Only do this when there's a display to open the window on.
    if (browserName === 'firefox' && process.platform === 'linux' && process.env.DISPLAY) {
        return false;
    }
    return true;
};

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
                browser = await playwright[browserName].launch({
                    headless: shouldRunHeadless(browserName)
                });
                context.page = await browser.newPage();
                context.page.on('pageerror', error => {
                    console.error(`${browserName} page error: ${error.stack}`);
                });
            });

            after(async () => {
                if (browser) await browser.close();
            });

            defineTests(context);
        });
    }
};

module.exports = {describeEachBrowser};
