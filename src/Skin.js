const twgl = require('twgl.js');

const RenderConstants = require('./RenderConstants');
const Silhouette = require('./Silhouette');

const REQUESTS_BEFORE_VISIBLE_BOX = 8;

/**
 * A texture with a part of a skin. "Pixels" are the ones of the texture with the whole skin.
 * @typedef {object} TexturePart
 * @property {WebGLTexture} texture The texture
 * @property {number} left Texture coordinate of the left side in the texture with the whole skin
 * @property {number} top Texture coordinate of the top side in the texture with the whole skin
 * @property {number} scaleX Width of the whole skin divided by the width of the part
 * @property {number} scaleY Height of the whole skin divided by the height of the part
 */

class Skin {
    /**
     * Create a Skin, which stores and/or generates textures for use in rendering.
     * @param {int} id - The unique ID for this Skin.
     * @param {RenderWebGL} renderer - The renderer which will use this skin.
     * @constructor
     */
    constructor (id, renderer) {
        /** @type {RenderWebGL} */
        this._renderer = renderer;

        /** @type {int} */
        this._id = id;

        /** @type {Vec3} */
        this._rotationCenter = twgl.v3.create(0, 0);

        /** @type {WebGLTexture} */
        this._texture = null;

        /**
         * The uniforms to be used by the vertex and pixel shaders.
         * Some of these are used by other parts of the renderer as well.
         * @type {Object.<string,*>}
         * @private
         */
        this._uniforms = {
            /**
             * The nominal (not necessarily current) size of the current skin.
             * @type {Array<number>}
             */
            u_skinSize: [0, 0],

            /**
             * The actual WebGL texture object for the skin.
             * @type {WebGLTexture}
             */
            u_skin: null
        };

        /**
         * A silhouette to store touching data, skins are responsible for keeping it up to date.
         * @protected
         */
        this._silhouette = new Silhouette(renderer);

        /**
         * Whether this skin might include private information about the user.
         */
        this.private = false;

        /**
         * Used by {@link RenderWebGL#flushStampsOfSkin} to find out if there are stamps of this skin that haven't
         * been drawn yet.
         * @type {number}
         */
        this._stampGeneration = -1;

        /**
         * See {@link getVisibleBox}. null if it is not known yet.
         * @type {Float32Array|null}
         */
        this._visibleBox = null;

        /** true if {@link getTexturePart} might not return null. */
        this.hasTextureParts = false;

        /** How often {@link getVisibleBox} was called. */
        this._visibleBoxRequests = 0;

        /**
         * Convex hull of a drawable with this skin and without effects, see
         * RenderWebGL#_getConvexHullPointsForDrawable
         * @type {{points: Array<Array<number>>, silhouetteVersion: number, width: number, height: number}|null}
         */
        this.hull = null;
    }

    /**
     * Dispose of this object. Do not use it after calling this method.
     */
    dispose () {
        if (this._emptyImageTexture) {
            this._renderer.gl.deleteTexture(this._emptyImageTexture);
            this._emptyImageTexture = null;
        }
        this._id = RenderConstants.ID_NONE;
    }

    /**
     * @return {int} the unique ID for this Skin.
     */
    get id () {
        return this._id;
    }

    /**
     * @returns {Vec3} the origin, in object space, about which this Skin should rotate.
     */
    get rotationCenter () {
        return this._rotationCenter;
    }

    /**
     * @abstract
     * @return {Array<number>} the "native" size, in texels, of this skin.
     */
    get size () {
        return [0, 0];
    }

    /**
     * Should this skin's texture be filtered with nearest-neighbor or linear interpolation at the given scale?
     * @param {?Array<Number>} scale The screen-space X and Y scaling factors at which this skin's texture will be
     * displayed, as percentages (100 means 1 "native size" unit is 1 screen pixel; 200 means 2 screen pixels, etc).
     * @param {Drawable} drawable The drawable that this skin's texture will be applied to.
     * @return {boolean} True if this skin's texture, as returned by {@link getTexture}, should be filtered with
     * nearest-neighbor interpolation.
     */
    useNearest (scale, drawable) {
        return true;
    }

    /**
     * Get the center of the current bounding box
     * @return {Array<number>} the center of the current bounding box
     */
    calculateRotationCenter () {
        return [this.size[0] / 2, this.size[1] / 2];
    }

    /**
     * @abstract
     * @param {Array<number>} scale - The scaling factors to be used.
     * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given size.
     */
    getTexture (scale) {
        return this._emptyImageTexture;
    }

    /**
     * Determine if the skin's size and rotation center properties are accurate.
     * Default implementation returns true if getTexture([100, 100]) succeeds
     * as this indicates that the skin is ready to be rendered. Child classes
     * should override appropriately if getTexture() is known to be slow.
     * @returns {boolean} true if size and rotation center are accurate.
     */
    isMetricsReady () {
        return !!this.getTexture([100, 100]);
    }

    /**
     * Get the bounds of the drawable for determining its fenced position.
     * @param {Array<number>} drawable - The Drawable instance this skin is using.
     * @param {?Rectangle} result - Optional destination for bounds calculation.
     * @return {!Rectangle} The drawable's bounds. For compatibility with Scratch 2, we always use getAABB.
     */
    getFenceBounds (drawable, result) {
        return drawable.getAABB(result);
    }

    /**
     * Update and returns the uniforms for this skin.
     * @param {Array<number>} scale - The scaling factors to be used.
     * @returns {object.<string, *>} the shader uniforms to be used when rendering with this Skin.
     */
    getUniforms (scale) {
        this._uniforms.u_skin = this.getTexture(scale);
        this._uniforms.u_skinSize = this.size;
        return this._uniforms;
    }

    /**
     * Get a texture that only has the visible part of this skin. This does not work for effects that change the shape.
     * @param {Array<number>} scale - The scaling factors to be used.
     * @returns {TexturePart|null} The texture, or null if {@link getTexture} has to be used.
     */
    getTexturePart (scale) {
        return null;
    }

    /**
     * Create the texture that is needed for this scale, if it doesn't exist.
     * @param {Array<number>} scale - The scaling factors to be used.
     * @param {boolean} canUsePart - true if the result of {@link getTexturePart} can be used
     */
    prepareTexture (scale, canUsePart) {
        if (!canUsePart || this.getTexturePart(scale) === null) {
            this.getTexture(scale);
        }
    }

    /**
     * @param {number} scaleX - The horizontal scaling factor to be used.
     * @param {number} scaleY - The vertical scaling factor to be used.
     * @returns {boolean} true if this scale already has a texture, from {@link getTexture} or {@link getTexturePart}.
     */
    hasTexture (scaleX, scaleY) {
        return true;
    }

    /**
     * Same as {@link hasTexture} for those who want to check many scales by themselves.
     * @param {number} scale - The scaling factor to be used in one direction. The other one is not larger.
     * @returns {Array<number>|null} hasTexture is true if the largest scale is above the first number and at most the
     *   second one. null if it is false for this scale, or if this kind of skin can change without telling the renderer.
     */
    getTextureRange (scale) {
        return null;
    }

    /**
     * Get the part of this skin that can have visible pixels, in texture coordinates. See VisibleBox.js. Finding it
     * takes a while, so only call this if it could save a lot. The first calls return null, because it's not worth it
     * for a skin that isn't used often.
     * @returns {Float32Array|null} The box or null if it is not known.
     */
    getVisibleBox () {
        if (this._visibleBox === null && ++this._visibleBoxRequests > REQUESTS_BEFORE_VISIBLE_BOX) {
            this._visibleBox = this._findVisibleBox();
        }
        return this._visibleBox;
    }

    /**
     * @returns {Float32Array|null} The box or null if this kind of skin can't find it.
     */
    _findVisibleBox () {
        return null;
    }

    emitWasAltered () {
        this._renderer.skinWasAltered(this);
    }

    /**
     * If the skin defers silhouette operations until the last possible minute,
     * this will be called before isTouching uses the silhouette.
     */
    updateSilhouette () {
        this._silhouette.unlazy();
    }

    /**
     * Set this skin's texture to the given image.
     * @param {ImageData|HTMLCanvasElement} textureData - The canvas or image data to set the texture to.
     */
    _setTexture (textureData) {
        const gl = this._renderer.gl;

        this._renderer.flushStampsOfSkin(this);

        gl.bindTexture(gl.TEXTURE_2D, this._texture);
        // Premultiplied alpha is necessary for proper blending.
        // See http://www.realtimerendering.com/blog/gpus-prefer-premultiplication/
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, textureData);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

        this._silhouette.update(textureData);
        this._visibleBox = null;
    }

    /**
     * Set the contents of this skin to an empty skin.
     * @fires Skin.event:WasAltered
     */
    setEmptyImageData () {
        this._renderer.flushStampsOfSkin(this);

        // Free up the current reference to the _texture
        this._texture = null;

        if (!this._emptyImageData) {
            // Create a transparent pixel
            this._emptyImageData = new ImageData(1, 1);

            // Create a new texture and update the silhouette
            const gl = this._renderer.gl;

            const textureOptions = {
                auto: true,
                wrap: gl.CLAMP_TO_EDGE,
                src: this._emptyImageData
            };

            // Note: we're using _emptyImageTexture here instead of _texture
            // so that we can cache this empty texture for later use as needed.
            // this._texture can get modified by other skins (e.g. BitmapSkin
            // and SVGSkin, so we can't use that same field for caching)
            this._emptyImageTexture = twgl.createTexture(gl, textureOptions);
        }

        this._rotationCenter[0] = 0;
        this._rotationCenter[1] = 0;

        this._silhouette.update(this._emptyImageData);
        this.emitWasAltered();
    }

    /**
     * Does this point touch an opaque or translucent point on this skin?
     * Nearest Neighbor version
     * The caller is responsible for ensuring this skin's silhouette is up-to-date.
     * @see updateSilhouette
     * @see Drawable.updateCPURenderAttributes
     * @param {twgl.v3} vec A texture coordinate.
     * @return {boolean} Did it touch?
     */
    isTouchingNearest (vec) {
        return this._silhouette.isTouchingNearest(vec);
    }

    /**
     * Does this point touch an opaque or translucent point on this skin?
     * Linear Interpolation version
     * The caller is responsible for ensuring this skin's silhouette is up-to-date.
     * @see updateSilhouette
     * @see Drawable.updateCPURenderAttributes
     * @param {twgl.v3} vec A texture coordinate.
     * @return {boolean} Did it touch?
     */
    isTouchingLinear (vec) {
        return this._silhouette.isTouchingLinear(vec);
    }

}

module.exports = Skin;
