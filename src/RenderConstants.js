/** @module RenderConstants */

/**
 * Various constants meant for use throughout the renderer.
 * @enum
 */
module.exports = {
    /**
     * The ID value to use for "no item" or when an object has been disposed.
     * @const {int}
     */
    ID_NONE: -1,

    /**
     * Sprite Fencing - The number of pixels a sprite is required to leave remaining
     * onscreen around the edge of the staging area.
     * @const {number}
     */
    FENCE_WIDTH: 15,

    /**
     * @enum {string}
     */
    Events: {
        /**
         * Event emitted when the high quality render option changes.
         */
        UseHighQualityRenderChanged: 'UseHighQualityRenderChanged',

        /**
         * Event emitted when the private skin access option changes.
         */
        AllowPrivateSkinAccessChanged: 'AllowPrivateSkinAccessChanged',

        /**
         * NativeSizeChanged event
         *
         * @event RenderWebGL#event:NativeSizeChanged
         * @type {object}
         * @property {Array<int>} newSize - the new size of the renderer
         */
        NativeSizeChanged: 'NativeSizeChanged',

        /**
         * Event emitted when the WebGL context is lost.
         *
         * @event RenderWebGL#event:ContextLost
         */
        ContextLost: 'ContextLost'
    }
};
