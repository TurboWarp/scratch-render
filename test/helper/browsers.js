const playwright = require('playwright');

const BROWSER_NAMES = ['chromium', 'firefox', 'webkit'];

/**
 * Run a callback with a fresh page in each browser, one browser at a time.
 * @param {function(import('playwright').Page, string): Promise<void>} callback Receives the page and browser name.
 */
const forEachBrowser = async callback => {
    for (const browserName of BROWSER_NAMES) {
        const browser = await playwright[browserName].launch();
        try {
            const page = await browser.newPage();
            await callback(page, browserName);
        } finally {
            await browser.close();
        }
    }
};

module.exports = {forEachBrowser};
