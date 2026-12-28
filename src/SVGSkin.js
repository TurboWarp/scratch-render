const twgl = require('twgl.js');

const Skin = require('./Skin');
const {loadSvgString, serializeSvgToString} = require('@turbowarp/scratch-svg-renderer');
const ShaderManager = require('./ShaderManager');
const {getBoxOfImage} = require('./VisibleBox');

/**
 * All scaled renderings of the SVG are stored in an array. The 1.0 scale of
 * the SVG is stored at the 8th index. The smallest possible 1 / 256 scale
 * rendering is stored at the 0th index.
 * @const {number}
 */
const INDEX_OFFSET = 8;

/**
 * If a texture would have at least this many pixels, it is worth to find out if only a part of them is visible. Some
 * animations and 3D engines have a lot of large costumes that are mostly empty. Others have an invisible shape around the
 * costume that makes it 20 times larger than the stage, to get around the limits for sizes and positions.
 *
 * Positions in the texture can be rounded differently with a part. That changes some colors by 1/255. Without smoothing
 * (see useNearest) it can also move an edge by one pixel if the costume is exactly between two pixels.
 */
const MINIMUM_PIXELS_FOR_PART = 1024 * 1024;

/** Only use a part if it has at most this much of the pixels. */
const MAXIMUM_PART = 0.5;

/**
 * Shared by all skins, to draw something without overwriting the silhouette's image on the skin's own canvas.
 * @type {CanvasRenderingContext2D|null}
 */
let __sharedContext = null;

class SVGSkin extends Skin {
    /**
     * Create a new SVG skin.
     * @param {!int} id - The ID for this Skin.
     * @param {!RenderWebGL} renderer - The renderer which will use this skin.
     * @constructor
     * @extends Skin
     */
    constructor (id, renderer) {
        super(id, renderer);

        /** @type {HTMLImageElement} */
        this._svgImage = document.createElement('img');

        /** @type {boolean} */
        this._svgImageLoaded = false;

        /** true if browsers probably need long to draw the image for the first time. See SkinPreparer. */
        this.hasGradients = false;

        /** @type {Array<number>} */
        this._size = [0, 0];

        /** @type {HTMLCanvasElement} */
        this._canvas = document.createElement('canvas');

        /** @type {CanvasRenderingContext2D} */
        this._context = this._canvas.getContext('2d');

        /** @type {Array<WebGLTexture>} */
        this._scaledMIPs = [];

        /**
         * Like _scaledMIPs, but with only the visible part. null if that is not worth it.
         * @type {Array<import('./Skin').TexturePart|null>}
         */
        this._parts = [];

        /** @type {number} */
        this._largestMIPScale = 0;

        /**
        * Ratio of the size of the SVG and the max size of the WebGL texture
        * @type {Number}
        */
        this._maxTextureScale = 1;
    }

    /**
     * Dispose of this object. Do not use it after calling this method.
     */
    dispose () {
        this.resetMIPs();
        this._svgImage.onload = null;
        super.dispose();
    }

    /**
     * @return {Array<number>} the natural size, in Scratch units, of this skin.
     */
    get size () {
        return [this._size[0], this._size[1]];
    }

    useNearest (scale, drawable) {
        // If the effect bits for mosaic, pixelate, whirl, or fisheye are set, use linear
        if ((drawable.enabledEffects & (
            ShaderManager.EFFECT_INFO.fisheye.mask |
            ShaderManager.EFFECT_INFO.whirl.mask |
            ShaderManager.EFFECT_INFO.pixelate.mask |
            ShaderManager.EFFECT_INFO.mosaic.mask
        )) !== 0) {
            return false;
        }

        // We can't use nearest neighbor unless we are a multiple of 90 rotation
        if (drawable._direction % 90 !== 0) {
            return false;
        }

        // Because SVG skins' bounding boxes are currently not pixel-aligned, the idea here is to hide blurriness
        // by using nearest-neighbor scaling if one screen-space pixel is "close enough" to one texture pixel.
        // If the scale of the skin is very close to 100 (0.99999 variance is okay I guess)
        // TODO: Make this check more precise. We should use nearest if there's less than one pixel's difference
        // between the screen-space and texture-space sizes of the skin. Mipmaps make this harder because there are
        // multiple textures (and hence multiple texture spaces) and we need to know which one to choose.
        if (Math.abs(scale[0]) > 99 && Math.abs(scale[0]) < 101 &&
            Math.abs(scale[1]) > 99 && Math.abs(scale[1]) < 101) {
            return true;
        }
        return false;
    }

    /**
     * Create a MIP for a given scale.
     * @param {number} scale - The relative size of the MIP
     * @return {SVGMIP} An object that handles creating and updating SVG textures.
     */
    createMIP (scale) {
        const isLargestMIP = this._largestMIPScale < scale;
        // TW: Silhouette will lazily read image data from our <canvas>, so it must not change before that. Reading it now
        // would be slow because it has to wait for the GPU, and in most cases nothing ever needs it. So smaller MIPs are
        // drawn on another <canvas>. The largest MIP can replace the image because we will update the silhouette later.
        let context = this._context;
        if (!isLargestMIP && this._silhouette._lazyData) {
            if (!__sharedContext) {
                __sharedContext = document.createElement('canvas').getContext('2d');
            }
            context = __sharedContext;
        }
        const canvas = context.canvas;

        const [width, height] = this._size;
        if (!this._canDraw(scale)) return super.getTexture();
        this._drawImage(context, scale, 0, 0, Math.floor(width * scale), Math.floor(height * scale));

        const mip = this._createTexture(canvas);

        // Check if this is the largest MIP created so far. Currently, silhouettes only get scaled up.
        if (isLargestMIP) {
            this._silhouette.update(canvas);
            this._largestMIPScale = scale;
        }

        return mip;
    }

    /**
     * @param {number} scale - The relative size of the MIP
     * @returns {boolean} true if an image of this size has any pixels.
     */
    _canDraw (scale) {
        return (
            Math.floor(this._size[0] * scale) > 0 &&
            Math.floor(this._size[1] * scale) > 0 &&
            // Even if the canvas at the current scale has a nonzero size, the image's dimensions are floored
            // pre-scaling; e.g. if an image has a width of 0.4 and is being rendered at 3x scale, the canvas will have
            // a width of 1, but the image's width will be rounded down to 0 on some browsers (Firefox) prior to being
            // drawn at that scale, resulting in an IndexSizeError if we attempt to draw it.
            this._svgImage.naturalWidth > 0 &&
            this._svgImage.naturalHeight > 0
        );
    }

    /**
     * @param {CanvasRenderingContext2D} context - Everything on its canvas is replaced.
     * @param {number} scale - The relative size of the MIP
     * @param {number} left - First column of pixels to draw
     * @param {number} top - First row of pixels to draw
     * @param {number} width - Number of columns to draw
     * @param {number} height - Number of rows to draw
     */
    _drawImage (context, scale, left, top, width, height) {
        context.canvas.width = width;
        context.canvas.height = height;
        context.clearRect(0, 0, width, height);
        context.setTransform(scale, 0, 0, scale, -left, -top);
        context.drawImage(this._svgImage, 0, 0);
    }

    /**
     * @returns {boolean} true if the browser hasn't read the image yet
     */
    isLoading () {
        return !this._svgImageLoaded && !this._svgImage.complete;
    }

    /**
     * @returns {boolean} true if the image can be drawn but nothing has drawn it so far. See SkinPreparer.
     */
    needsPreparation () {
        return this._svgImageLoaded && this._largestMIPScale === 0 && this._canDraw(1);
    }

    /**
     * Draw the whole image so that it fits.
     * @param {CanvasRenderingContext2D} context - Everything on its canvas is replaced.
     */
    drawSmall (context) {
        const {width, height} = context.canvas;
        const scale = Math.min(1, width / this._size[0], height / this._size[1]);
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, width, height);
        context.setTransform(scale, 0, 0, scale, 0, 0);
        context.drawImage(this._svgImage, 0, 0);
    }

    /**
     * @param {HTMLCanvasElement} canvas - The image
     * @returns {WebGLTexture} A new texture with the image
     */
    _createTexture (canvas) {
        // TW: Reading image data from <canvas> is very slow and causes animations to stutter,
        // so we just use the canvas directly instead.
        return twgl.createTexture(this._renderer.gl, {
            auto: false,
            wrap: this._renderer.gl.CLAMP_TO_EDGE,
            src: canvas,
            premultiplyAlpha: true
        });
    }

    /**
     * Give the silhouette the same image as createMIP(), but without creating a texture. The image is drawn when
     * something needs the silhouette.
     * @param {number} scale - The relative size of the MIP
     */
    _updateSilhouetteLater (scale) {
        if (this._largestMIPScale >= scale || !this._canDraw(scale)) return;
        this._largestMIPScale = scale;
        const width = Math.floor(this._size[0] * scale);
        const height = Math.floor(this._size[1] * scale);
        this._silhouette.updateLater(width, height, () => {
            this._drawImage(this._context, scale, 0, 0, width, height);
            return this._canvas;
        });
    }

    updateSilhouette (scale = [100, 100]) {
        // Ensure a silhouette exists.
        const level = this._getMIPLevel(Math.max(Math.abs(scale[0]), Math.abs(scale[1])));
        if (this._svgImageLoaded && !this._scaledMIPs[level] && this._isLarge(level)) {
            // Maybe the texture will not be needed, or only a part of it.
            this._updateSilhouetteLater(Math.pow(2, level - INDEX_OFFSET));
        } else {
            this.getTexture(scale);
        }
        this._silhouette.unlazy();
    }

    isMetricsReady () {
        // The default implementation creates a texture for this scale. Only the silhouette has to know about it.
        if (this._svgImageLoaded) this._updateSilhouetteLater(1);
        return true;
    }

    /**
     * @param {Array<number>} scale - The scaling factors to be used, each in the [0,100] range.
     * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given scale.
     */
    getTexture (scale) {
        // The texture only ever gets uniform scale. Take the larger of the two axes.
        const scaleMax = scale ? Math.max(Math.abs(scale[0]), Math.abs(scale[1])) : 100;
        const mipLevel = this._getMIPLevel(scaleMax);

        if (this._svgImageLoaded && !this._scaledMIPs[mipLevel]) {
            // Can't use bitwise stuff here because we need to handle negative exponents
            this._scaledMIPs[mipLevel] = this.createMIP(Math.pow(2, mipLevel - INDEX_OFFSET));
        }

        return this._scaledMIPs[mipLevel] || super.getTexture();
    }

    /**
     * @param {number} scaleMax - The larger scale of both axes, in percent.
     * @returns {number} Index in _scaledMIPs
     */
    _getMIPLevel (scaleMax) {
        const requestedScale = Math.min(scaleMax / 100, this._maxTextureScale);

        // Math.ceil(Math.log2(scale)) means we use the "1x" texture at (0.5, 1] scale,
        // the "2x" texture at (1, 2] scale, the "4x" texture at (2, 4] scale, etc.
        // This means that one texture pixel will always be between 0.5x and 1x the size of one rendered pixel,
        // but never bigger than one rendered pixel--this prevents blurriness from blowing up the texture too much.
        return Math.max(Math.ceil(Math.log2(requestedScale)) + INDEX_OFFSET, 0);
    }

    /**
     * @param {number} level - Index in _scaledMIPs
     * @returns {boolean} true if the texture is so large that a part could be better
     */
    _isLarge (level) {
        const scale = Math.pow(2, level - INDEX_OFFSET);
        return this._size[0] * scale * this._size[1] * scale >= MINIMUM_PIXELS_FOR_PART;
    }

    getTexturePart (scale) {
        const level = this._getMIPLevel(Math.max(Math.abs(scale[0]), Math.abs(scale[1])));
        if (typeof this._parts[level] === 'undefined') {
            // Something could have replaced these to get other images.
            if (this.getTexture !== originalGetTexture || this.createMIP !== originalCreateMIP) return null;
            if (!this._svgImageLoaded || this._scaledMIPs[level] || !this._isLarge(level)) return null;
            this._parts[level] = this._createPart(Math.pow(2, level - INDEX_OFFSET));
        }
        return this._parts[level];
    }

    /**
     * @param {number} scale - The relative size of the MIP
     * @returns {import('./Skin').TexturePart|null} null if it's not worth it.
     */
    _createPart (scale) {
        if (!this._canDraw(scale)) return null;
        if (this._visibleBox === null) this._visibleBox = this._findVisibleBox();
        const box = this._visibleBox;
        const width = Math.floor(this._size[0] * scale);
        const height = Math.floor(this._size[1] * scale);
        // One more pixel on each side. So if something reads the texture outside of the part, it gets an empty pixel,
        // unless the visible part ends at the edge of the image, where it gets the same as without parts.
        const left = Math.max(0, Math.floor(box[0] * width) - 1);
        const top = Math.max(0, Math.floor(box[1] * height) - 1);
        const partWidth = Math.min(width, Math.ceil(box[2] * width) + 1) - left;
        const partHeight = Math.min(height, Math.ceil(box[3] * height) + 1) - top;
        if (partWidth * partHeight > width * height * MAXIMUM_PART) return null;

        if (!__sharedContext) {
            __sharedContext = document.createElement('canvas').getContext('2d');
        }
        this._drawImage(__sharedContext, scale, left, top, partWidth, partHeight);
        const texture = this._createTexture(__sharedContext.canvas);
        this._updateSilhouetteLater(scale);
        this.hasTextureParts = true;
        return {
            texture,
            left: left / width,
            top: top / height,
            scaleX: width / partWidth,
            scaleY: height / partHeight
        };
    }

    /**
     * @param {number} level - Index in _scaledMIPs
     * @returns {boolean} See hasTexture()
     */
    _hasLevel (level) {
        return !!(this._scaledMIPs[level] || this._parts[level]);
    }

    hasTexture (scaleX, scaleY) {
        return this._hasLevel(this._getMIPLevel(Math.max(Math.abs(scaleX), Math.abs(scaleY))));
    }

    getTextureRange (scale) {
        const level = this._getMIPLevel(Math.abs(scale));
        if (!this._hasLevel(level)) {
            return null;
        }
        let low = level;
        while (low > 0 && this._hasLevel(low - 1)) low--;
        let high = level;
        while (this._hasLevel(high + 1)) high++;
        // The result of Math.log2 is rounded, so numbers slightly above a power of 2 can belong to either level.
        const smallest = low === 0 ? -1 : Math.pow(2, low - 1 - INDEX_OFFSET) * 100 * (1 + 1e-9);
        const largest = high >= this._getMIPLevel(Infinity) ? Infinity : Math.pow(2, high - INDEX_OFFSET) * 100;
        return [smallest, largest];
    }

    _findVisibleBox () {
        if (!this._svgImageLoaded || this._svgImage.naturalWidth <= 0 || this._svgImage.naturalHeight <= 0) {
            return null;
        }
        // Not the size of the image, which can be rounded.
        return getBoxOfImage(this._svgImage, this._size[0], this._size[1]);
    }

    /**
     * Do a hard reset of the existing MIPs by deleting them.
     */
    resetMIPs () {
        this._visibleBox = null;
        this._renderer.flushStampsOfSkin(this);
        this._scaledMIPs.forEach(oldMIP => this._renderer.gl.deleteTexture(oldMIP));
        this._scaledMIPs.length = 0;
        this._parts.forEach(part => {
            if (part) this._renderer.gl.deleteTexture(part.texture);
        });
        this._parts.length = 0;
        this.hasTextureParts = false;
        this._largestMIPScale = 0;
    }

    /**
     * Set the contents of this skin to a snapshot of the provided SVG data.
     * @param {string} svgData - new SVG to use.
     * @param {Array<number>} [rotationCenter] - Optional rotation center for the SVG. If not supplied, it will be
     * calculated from the bounding box
     * @fires Skin.event:WasAltered
     */
    setSVG (svgData, rotationCenter) {
        const svgTag = loadSvgString(svgData);
        const svgText = serializeSvgToString(svgTag, this._renderer.customFonts);
        this.hasGradients = /<(?:linear|radial)Gradient/.test(svgText);
        this._renderer.flushStampsOfSkin(this);
        // Until the new image has loaded, the silhouette is the one of the old image.
        this._silhouette.drawNow();
        this._svgImageLoaded = false;

        const {x, y, width, height} = svgTag.viewBox.baseVal;
        // While we're setting the size before the image is loaded, this doesn't cause the skin to appear with the wrong
        // size for a few frames while the new image is loading, because we don't emit the `WasAltered` event, telling
        // drawables using this skin to update, until the image is loaded.
        // We need to do this because the VM reads the skin's `size` directly after calling `setSVG`.
        // TODO: return a Promise so that the VM can read the skin's `size` after the image is loaded.
        this._size[0] = width;
        this._size[1] = height;

        // If there is another load already in progress, replace the old onload to effectively cancel the old load
        this._svgImage.onload = () => {
            if (width === 0 || height === 0) {
                super.setEmptyImageData();
                return;
            }

            const maxDimension = Math.ceil(Math.max(width, height));
            const rendererMax = this._renderer.maxTextureDimension;
            let testScale = 2;
            for (testScale; maxDimension * testScale <= rendererMax; testScale *= 2) {
                this._maxTextureScale = testScale;
            }

            this.resetMIPs();

            if (typeof rotationCenter === 'undefined') rotationCenter = this.calculateRotationCenter();
            // Compensate for viewbox offset.
            // See https://github.com/LLK/scratch-render/pull/90.
            this._rotationCenter[0] = rotationCenter[0] - x;
            this._rotationCenter[1] = rotationCenter[1] - y;

            this._svgImageLoaded = true;

            this.emitWasAltered();
        };

        this._svgImage.src = `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`;
    }

}

const originalGetTexture = SVGSkin.prototype.getTexture;
const originalCreateMIP = SVGSkin.prototype.createMIP;

module.exports = SVGSkin;
