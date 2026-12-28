const twgl = require('twgl.js');

const SVGSkin = require('./SVGSkin');

/** Width and height that images are drawn with. */
const SIZE = 100;

/** Draw more images at once if the last ones took less time than this (ms). */
const SHORT_TIME = 20;

/**
 * Never draw more images than this at once. If the project starts, it has to wait for these, and each one could need long.
 */
const MAXIMUM_IMAGES = 4;

/** Stop if there is less time left than this (ms). */
const MINIMUM_TIME = 5;

/**
 * Draws each SVG once before a project needs it. The first time a browser draws certain gradients, strokes, and so on, it
 * makes shaders for them. A single small costume can take half a second, and then the project stops for that time. After
 * that, it is quick in every size. So this draws them small, and does not keep the result.
 */
class SkinPreparer {
    /** @param {RenderWebGL} renderer The renderer */
    constructor (renderer) {
        this._renderer = renderer;
        const skins = renderer._allSkins.filter(skin => skin instanceof SVGSkin);
        /**
         * What to draw, in order. Gradients need the most time. Most projects only have a few of them, but some have
         * hundreds of letters.
         * @type {Array<SVGSkin>}
         */
        this._skins = [...skins.filter(skin => skin.hasGradients), ...skins.filter(skin => !skin.hasGradients)];
        /** Index of the next one */
        this._nextSkin = 0;
        /** @type {CanvasRenderingContext2D|null} */
        this._context = null;
        /** @type {WebGLTexture|null} */
        this._texture = null;
        /**
         * Something that tells when the GPU is done with the last images
         * @type {WebGLSync|null}
         */
        this._sync = null;
        /** When these images were drawn. */
        this._startTime = 0;
        /** How many images to draw next */
        this._count = 1;
    }

    /**
     * Do a part of the work, if the last one is done. Call this again until it returns false.
     * @param {{timeRemaining: function(): number}} deadline From requestIdleCallback
     * @returns {boolean} false if there is nothing left.
     */
    continue (deadline) {
        const gl = this._renderer.gl;
        // WebGL 1 can't tell when the GPU is done. If we gave it everything at once, a project that starts early would
        // have to wait for all of it.
        if (typeof gl.fenceSync !== 'function' || gl.isContextLost()) return this._finish();
        if (this._sync !== null) {
            if (gl.getSyncParameter(this._sync, gl.SYNC_STATUS) !== gl.SIGNALED) return true;
            gl.deleteSync(this._sync);
            this._sync = null;
            const isShort = performance.now() - this._startTime < SHORT_TIME;
            this._count = isShort ? Math.min(MAXIMUM_IMAGES, this._count * 2) : 1;
        }

        this._startTime = performance.now();
        const skins = this._skins;
        let drawn = 0;
        while (drawn < this._count && this._nextSkin < skins.length && deadline.timeRemaining() > MINIMUM_TIME) {
            const skin = skins[this._nextSkin];
            // Try again later.
            if (skin.isLoading()) break;
            if (skin.needsPreparation()) {
                this._draw(skin);
                drawn++;
            }
            this._nextSkin++;
        }
        if (drawn !== 0) {
            this._sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            gl.flush();
        } else if (this._nextSkin >= skins.length) {
            return this._finish();
        }
        return true;
    }

    /**
     * @param {SVGSkin} skin The skin
     */
    _draw (skin) {
        const gl = this._renderer.gl;
        if (this._context === null) {
            const canvas = document.createElement('canvas');
            canvas.width = SIZE;
            canvas.height = SIZE;
            this._context = canvas.getContext('2d');
            this._texture = gl.createTexture();
        }
        skin.drawSmall(this._context);
        // Browsers don't draw anything until something needs the result.
        twgl.setTextureFromElement(gl, this._texture, this._context.canvas, {
            auto: false,
            premultiplyAlpha: true
        });
    }

    /**
     * @returns {boolean} false
     */
    _finish () {
        if (this._context !== null) {
            this._renderer.gl.deleteTexture(this._texture);
            this._texture = null;
            this._context = null;
        }
        return false;
    }
}

module.exports = SkinPreparer;
