/* global CanvasRenderingContext2D, document */

/**
 * Runs in the browser. Draws costumes at different sizes and finds out what the silhouette contains after that.
 * @param {Function} Renderer RenderWebGL
 * @returns {Promise<Array<{readsBefore: number, reads: number, width: number, touching: Array<boolean>}>>} For each
 * costume: how often pixels were read by drawing, and by the silhouette, how large the silhouette is and whether some
 * points touch it.
 */
const runSVGSizes = async Renderer => {
    const renderer = new Renderer(document.createElement('canvas'));
    renderer.setLayerGroupOrdering(['sprite']);
    const original = CanvasRenderingContext2D.prototype.getImageData;
    let reads = 0;
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        reads++;
        return original.apply(this, args);
    };
    try {
        const results = [];
        // Several times because the canvas for smaller sizes is shared.
        for (let i = 0; i < 6; i++) {
            const id = renderer.createSVGSkin(
                `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
                    <circle cx="20" cy="20" r="${10 + i}" fill="red"/>
                </svg>`,
                [20, 20]
            );
            const skin = renderer._allSkins[id];
            while (!skin._svgImageLoaded) await new Promise(resolve => setTimeout(resolve, 5));
            const drawable = renderer.createDrawable('sprite');
            renderer.updateDrawableSkinId(drawable, id);
            reads = 0;
            for (const size of [400, 50, 100, 20]) {
                renderer.updateDrawableDirectionScale(drawable, 90, [size, size]);
                renderer.draw();
            }
            const readsBefore = reads;
            skin.updateSilhouette([100, 100]);
            const touching = [0.5, 0.3, 0.05].map(x => skin.isTouchingNearest([x, 0.5]));
            results.push({readsBefore, reads: reads - readsBefore, width: skin._silhouette._width, touching});
            // The canvas of the silhouette can be used again now.
            renderer.updateDrawableDirectionScale(drawable, 90, [10, 10]);
            renderer.draw();
        }
        return results;
    } finally {
        CanvasRenderingContext2D.prototype.getImageData = original;
    }
};

if (typeof module !== 'undefined') module.exports = runSVGSizes;
