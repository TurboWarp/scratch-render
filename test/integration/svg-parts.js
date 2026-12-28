/* global document */

/**
 * Runs in the browser. Draws large costumes that are mostly empty with textures of only the visible part, and with
 * normal textures.
 * @param {Function} Renderer RenderWebGL
 * @returns {Promise<Array<{name: string, usedPart: boolean, visible: number, different: number, largest: number,
 * errors: Array<number>, touching: number, differentAnswers: number, differentPenAnswers: number}>>} For each scenario:
 * whether it used a part, how many pixels aren't empty, how many pixels are different, the largest difference, how many
 * questions about touching had the answer true, and how many answers are different, for the costume and for a stamp of it.
 */
const runSVGParts = async Renderer => {
    const costumes = {
        middle: '<circle cx="500" cy="300" r="60" fill="red" stroke="blue" stroke-width="5"/>',
        // Ends at the edge of the costume, which is sharp
        edge: '<rect x="650" y="900" width="100" height="120" fill="green"/><path d="M700 640 L900 700 L880 650" fill="#a0f8"/>',
        thin: '<path d="M200 100 C 240 300 280 80 330 200" stroke="black" stroke-width="0.7" fill="none"/>',
        full: '<rect x="1" y="1" width="1290" height="990" fill="orange"/>'
    };
    const setup = async (name, useParts) => {
        const renderer = new Renderer(document.createElement('canvas'));
        renderer.setLayerGroupOrdering(['pen', 'sprite']);
        const penSkin = renderer.createPenSkin();
        renderer.updateDrawableSkinId(renderer.createDrawable('pen'), penSkin);
        for (let i = 0; i < 500 && !renderer.canUseSpriteBatcher; i++) {
            renderer.dirty = true;
            renderer.draw();
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!renderer.canUseSpriteBatcher) throw new Error('Batches are not available');
        const id = renderer.createSVGSkin(
            `<svg xmlns="http://www.w3.org/2000/svg" width="1300" height="1000" viewBox="0 0 1300 1000">${costumes[name]}</svg>`,
            [450, 350]
        );
        const skin = renderer._allSkins[id];
        while (!skin._svgImageLoaded) await new Promise(resolve => setTimeout(resolve, 5));
        if (!useParts) skin.getTexturePart = () => null;
        const drawable = renderer.createDrawable('sprite');
        renderer.updateDrawableSkinId(drawable, id);

        // Something small to find out what the costume touches
        const image = document.createElement('canvas');
        image.width = image.height = 6;
        const context = image.getContext('2d');
        context.fillStyle = 'rgb(0, 0, 250)';
        context.fillRect(0, 0, 6, 6);
        const probe = renderer.createDrawable('sprite');
        renderer.updateDrawableSkinId(probe, renderer.createBitmapSkin(image, 1));
        renderer.updateDrawablePosition(probe, [1000, 1000]);
        return {renderer, penSkin, drawable, skin, probe};
    };
    /** Colors of the costumes */
    const COLORS = [[255, 0, 0], [0, 0, 255], [0, 128, 0], [0, 0, 0], [255, 165, 0], [255, 255, 255]];
    /** Moves the probe everywhere and asks all kinds of questions. */
    const ask = ({renderer, drawable, probe}, isPen) => {
        const answers = [];
        for (let y = -170; y <= 170; y += 20) {
            for (let x = -230; x <= 230; x += 20) {
                renderer.updateDrawablePosition(probe, [x, y]);
                for (const color of COLORS) answers.push(renderer.isTouchingColor(probe, color));
                answers.push(renderer.isTouchingColor(probe, COLORS[0], [0, 0, 250]));
                if (isPen) continue;
                answers.push(renderer.isTouchingDrawables(probe, [drawable]));
                answers.push(renderer.isTouchingDrawables(drawable, [probe]));
                answers.push(renderer.isTouchingColor(drawable, [0, 0, 250]));
                answers.push(renderer.isTouchingColor(drawable, [0, 0, 250], COLORS[0]));
            }
        }
        if (!isPen) {
            const {left, right, top, bottom} = renderer.getBounds(drawable);
            answers.push(left, right, top, bottom);
        }
        renderer.updateDrawablePosition(probe, [1000, 1000]);
        return answers;
    };
    const readPixels = (renderer, framebuffer, width, height) => {
        const gl = renderer.gl;
        const pixels = new Uint8Array(width * height * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels;
    };

    const results = [];
    for (const name of Object.keys(costumes)) {
        for (const [size, direction, position, effects = {}, quality = false] of [
            [100, 90, [0, 0]],
            [100, 0, [13, -40]],
            [100, 90, [0.3, 0.7]],
            [190, 90, [0, 0]],
            [200, 90, [-120, 40]],
            [350, 33, [40.3, -70.2]],
            [100, 33, [20, 30], {ghost: 50}],
            [-150, 120, [-60.5, 12.25], {ghost: 20}],
            [-270, 180, [20, 10], {color: 40, brightness: -20, ghost: 30}],
            [200, 90, [0, 0], {fisheye: 50}],
            [150, 70, [10, 20], {fisheye: -60, whirl: 90}],
            [100, 90, [0, 0], {whirl: 300, ghost: 40}],
            [120, 90, [-130, 30], {fisheye: 300}],
            [150, 90, [0, 0], {mosaic: 20}],
            [160, 45, [0, 0], {pixelate: 30, color: 90}],
            [130, 100, [-20, 30], {}, true]
        ]) {
            const outputs = [];
            for (const useParts of [false, true]) {
                const context = await setup(name, useParts);
                const {renderer, penSkin, drawable, skin} = context;
                renderer.setUseHighQualityRender(quality);
                if (quality) renderer.resize(960, 720);
                renderer.updateDrawablePosition(drawable, position);
                renderer.updateDrawableDirectionScale(drawable, direction, [size, Math.abs(size)]);
                for (const effect of Object.keys(effects)) renderer.updateDrawableEffect(drawable, effect, effects[effect]);
                renderer.penStamp(penSkin, drawable);
                renderer._doExitDrawRegion();
                const layer = renderer._allSkins[penSkin];
                const stamped = readPixels(renderer, layer.framebufferInfo.framebuffer, ...layer._size);
                // Only the stamp, then only the sprite. Its silhouette might not exist yet.
                renderer.updateDrawableVisible(drawable, false);
                const penAnswers = ask(context, true);
                renderer.updateDrawableVisible(drawable, true);
                renderer.penClear(penSkin);
                const answers = ask(context, false);
                renderer.dirty = true;
                renderer.draw();
                const {width, height} = renderer.gl.canvas;
                const drawn = readPixels(renderer, null, width, height);
                // Again, because the textures exist now
                answers.push(...ask(context, false), skin._silhouette._width, skin._silhouette._height);
                outputs.push({
                    pixels: [stamped, drawn],
                    answers,
                    penAnswers,
                    usedPart: skin._parts.some(i => i),
                    error: renderer.gl.getError()
                });
                // Browsers only allow a few at once.
                renderer.gl.getExtension('WEBGL_lose_context').loseContext();
            }
            const [expected, actual] = outputs;
            for (let i = 0; i < 2; i++) {
                let different = 0;
                let largest = 0;
                let visible = 0;
                for (let j = 0; j < expected.pixels[i].length; j += 4) {
                    let difference = 0;
                    for (let k = 0; k < 4; k++) {
                        difference = Math.max(
                            difference, Math.abs(expected.pixels[i][j + k] - actual.pixels[i][j + k])
                        );
                    }
                    if (difference !== 0) different++;
                    largest = Math.max(largest, difference);
                    if (expected.pixels[i][j + 3] !== 0 && expected.pixels[i][j + 1] !== 255) visible++;
                }
                results.push({
                    name: `${name} ${size} ${direction} ${JSON.stringify(effects)} ${quality} ${i ? 'drawn' : 'stamped'}`,
                    usedPart: actual.usedPart,
                    visible,
                    different,
                    largest,
                    errors: [expected.error, actual.error],
                    touching: expected.answers.filter(answer => answer === true).length,
                    differentAnswers: expected.answers.filter((answer, j) => answer !== actual.answers[j]).length,
                    differentPenAnswers:
                        expected.penAnswers.filter((answer, j) => answer !== actual.penAnswers[j]).length
                });
            }
        }
    }
    return results;
};

if (typeof module !== 'undefined') module.exports = runSVGParts;
