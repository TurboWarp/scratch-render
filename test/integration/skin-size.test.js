/* global render, ImageData */
const {test, before} = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const {describeEachBrowser} = require('../helper/browsers');

const indexHTML = path.resolve(__dirname, 'index.html');

describeEachBrowser(context => {
    before(async () => {
        await context.page.goto(`file://${indexHTML}`);
    });

    test('SVG skin size set properly', async () => {
        const skinSize = await context.page.evaluate(() => {
            const skinID = render.createSVGSkin(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 50 100"></svg>`);
            return render.getSkinSize(skinID);
        });
        assert.deepEqual(Array.from(skinSize), [50, 100]);
    });

    test('Bitmap skin size set correctly', async () => {
        const skinSize = await context.page.evaluate(() => {
            // Bitmap costumes are double resolution, so double the ImageData size
            const skinID = render.createBitmapSkin(new ImageData(100, 200), 2);
            return render.getSkinSize(skinID);
        });
        assert.deepEqual(Array.from(skinSize), [50, 100]);
    });

    test('Pen skin size set correctly', async () => {
        const skinSize = await context.page.evaluate(() => {
            const skinID = render.createPenSkin();
            return render.getSkinSize(skinID);
        });
        const nativeSize = await context.page.evaluate(() => render.getNativeSize());
        assert.deepEqual(Array.from(skinSize), Array.from(nativeSize));
    });

    test('Text bubble skin size set correctly', async () => {
        const skinSize = await context.page.evaluate(() => {
            const skinID = render.createTextSkin('say', 'Hello', false);
            return render.getSkinSize(skinID);
        });
        // The subtleties in font rendering may cause the size of the text bubble to vary, so just make sure it's not 0
        assert.notDeepEqual(Array.from(skinSize), [0, 0]);
    });
});
