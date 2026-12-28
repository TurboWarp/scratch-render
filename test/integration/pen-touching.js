/* global ImageData, document */

/**
 * Runs in the browser. Sprites draw lines and ask about colors in between, which only gets the pixels of the pen layer
 * that are necessary from the GPU. Compares that with getting all of them each time.
 * @param {Function} Renderer RenderWebGL
 * @param {number} seeds How many random scenarios to run
 * @returns {Promise<{questions: number, touching: number, incomplete: number, wrong: string[]}>} incomplete is how many
 * questions were answered while some pixels were outdated.
 */
const runPenTouching = async (Renderer, seeds) => {
    const createRandom = seed => {
        let state = ((seed + 1) * 48271) % 2147483647;
        return max => {
            state = (state * 48271) % 2147483647;
            return Math.floor(state / 2147483647 * max);
        };
    };
    const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [128, 128, 128], [255, 255, 255]];
    const createImage = (size, isRound, color) => {
        const image = new ImageData(size, size);
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                if (isRound && Math.hypot(x - (size / 2), y - (size / 2)) > size / 2) continue;
                image.data.set([...color, 255], ((y * size) + x) * 4);
            }
        }
        return image;
    };

    const setup = async isReference => {
        const renderer = new Renderer(document.createElement('canvas'));
        renderer.setLayerGroupOrdering(['background', 'pen', 'sprite']);
        const penSkin = renderer.createPenSkin();
        const penDrawable = renderer.createDrawable('pen');
        renderer.updateDrawableSkinId(penDrawable, penSkin);
        for (let i = 0; i < 500 && !renderer.canUseSpriteBatcher; i++) {
            renderer.dirty = true;
            renderer.draw();
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!renderer.canUseSpriteBatcher) throw new Error('Batches are not available');
        const skin = renderer._allSkins[penSkin];
        if (isReference) {
            skin.updateSilhouetteArea = function () {
                this.updateSilhouette();
            };
        }
        return {renderer, penSkin, penDrawable, skin, sprites: []};
    };

    const result = {questions: 0, touching: 0, incomplete: 0, wrong: []};
    const both = [await setup(false), await setup(true)];
    for (let seed = 0; seed < seeds; seed++) {
        const random = createRandom(seed);
        const spriteCount = 1 + random(8);
        const size = 2 + random(random(2) ? 12 : 60);
        const quality = random(4) === 0 ? 1 + (random(20) / 10) : 1;
        const isRound = random(2) === 0;
        const isLayerMoved = random(12) === 0;
        for (const {renderer, penSkin, penDrawable, sprites} of both) {
            for (const id of sprites) renderer.destroyDrawable(id, 'sprite');
            sprites.length = 0;
            renderer.penClear(penSkin);
            renderer.setUseHighQualityRender(quality !== 1);
            renderer._allSkins[penSkin].setRenderQuality(quality);
            renderer.updateDrawablePosition(penDrawable, isLayerMoved ? [7, -9] : [0, 0]);
            const spriteSkin = renderer.createBitmapSkin(createImage(size, isRound, colors[seed % 3]), 1);
            for (let i = 0; i < spriteCount; i++) {
                const id = renderer.createDrawable('sprite');
                renderer.updateDrawableSkinId(id, spriteSkin);
                sprites.push(id);
            }
        }
        const positions = both[0].sprites.map(() => [0, 0]);
        const steps = 40 + random(100);
        for (let step = 0; step < steps; step++) {
            const index = random(spriteCount);
            const kind = random(100);
            let action = null;
            if (kind < 60) {
                // Move, with the pen down most of the time
                const old = positions[index];
                const far = random(8) === 0 ? 300 : 14;
                const position = [
                    Math.max(-250, Math.min(250, old[0] + random(far * 2) - far + (random(10) / 10))),
                    Math.max(-190, Math.min(190, old[1] + random(far * 2) - far))
                ];
                positions[index] = position;
                const hasPen = random(4) !== 0;
                const color = colors[random(colors.length)];
                const attributes = {
                    diameter: random(6) === 0 ? 1 + random(60) : 1 + random(4),
                    color4f: [color[0] / 255, color[1] / 255, color[2] / 255, random(5) === 0 ? 0.5 : 1]
                };
                action = ({renderer, penSkin, sprites}) => {
                    if (hasPen) renderer.penLine(penSkin, attributes, old[0], old[1], position[0], position[1]);
                    renderer.updateDrawablePosition(sprites[index], position);
                };
            } else if (kind < 62) {
                action = ({renderer, penSkin}) => renderer.penClear(penSkin);
            } else if (kind < 65) {
                action = ({renderer, penSkin, sprites}) => renderer.penStamp(penSkin, sprites[index]);
            } else if (kind < 66) {
                const count = 1000 + random(3000);
                const x = random(480) - 240;
                action = ({renderer, penSkin}) => {
                    for (let i = 0; i < count; i++) {
                        renderer.penPoint(penSkin, {diameter: 1, color4f: [0, 0, 1, 1]}, x + (i % 9), (i % 300) - 150);
                    }
                };
            } else if (kind < 68) {
                action = ({renderer}) => renderer.draw();
            } else if (kind < 70) {
                action = ({renderer, sprites}) => renderer.updateDrawableVisible(sprites[index], step % 3 !== 0);
            }
            if (action !== null) {
                for (const renderer of both) action(renderer);
                if (random(3) === 0) continue;
            }

            const color = colors[random(colors.length)];
            const mask = random(5) === 0 ? colors[seed % 3] : null;
            const answers = both.map(({renderer, sprites}) => (
                renderer.isTouchingColor(sprites[index], color, ...(mask ? [mask] : []))
            ));
            result.questions++;
            if (answers[1]) result.touching++;
            if (both[0].skin.hasOutdatedSquares) result.incomplete++;
            if (answers[0] !== answers[1]) result.wrong.push(`seed ${seed} step ${step}: ${answers}`);
        }
        // In the end, everything has to be the same.
        const silhouettes = both.map(({skin}) => {
            skin.updateSilhouette();
            return skin._silhouette._colorData;
        });
        for (let i = 0; i < silhouettes[0].length; i++) {
            if (silhouettes[0][i] !== silhouettes[1][i]) {
                result.wrong.push(`seed ${seed}: pixels of the layer are different`);
                break;
            }
        }
    }
    return result;
};

if (typeof module !== 'undefined') module.exports = runPenTouching;
