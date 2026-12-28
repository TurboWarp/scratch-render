/**
 * @fileoverview
 * Which part of a skin has any visible pixels? Projects with a lot of large stamps often have costumes that are mostly
 * empty, and the GPU needs just as long for pixels that are empty.
 *
 * Boxes are arrays with left, top, right, bottom in texture coordinates: 0 to 1, with 0, 0 at the top left.
 */

/** Images are drawn with this width or height to find out, or their own if that is smaller. */
const SIZE = 256;

/**
 * But not smaller than this. Some costumes are 20 times larger than the stage, and then small things could disappear.
 */
const MINIMUM_SCALE = 1 / 8;

/** @type {CanvasRenderingContext2D|null} */
let __context = null;

/**
 * @param {Uint8ClampedArray} data RGBA image data
 * @param {number} w The width of the image
 * @param {number} h The height of the image
 * @returns {Float32Array} The box. It is a bit larger than what is visible. All 0 if nothing is.
 */
const getBoxOfPixels = (data, w, h) => {
    // One number for each pixel. It is only 0 if the pixel is empty.
    const pixels = new Uint32Array(data.buffer, data.byteOffset, w * h);
    let left = w;
    let right = -1;
    let top = h;
    let bottom = -1;
    for (let y = 0; y < h; y++) {
        const start = y * w;
        let x = 0;
        while (x < w && pixels[start + x] === 0) x++;
        if (x === w) continue;
        if (x < left) left = x;
        x = w - 1;
        while (pixels[start + x] === 0) x--;
        if (x > right) right = x;
        if (y < top) top = y;
        bottom = y;
    }
    if (right === -1) {
        return new Float32Array(4);
    }
    // One more pixel on each side, in case something is too faint in a small image.
    return new Float32Array([
        Math.max(0, (left - 1) / w),
        Math.max(0, (top - 1) / h),
        Math.min(1, (right + 2) / w),
        Math.min(1, (bottom + 2) / h)
    ]);
};

/**
 * @param {CanvasImageSource} image An image or a canvas
 * @param {number} width The width of the image
 * @param {number} height The height of the image
 * @returns {Float32Array} See {@link getBoxOfPixels}
 */
const getBoxOfImage = (image, width, height) => {
    if (__context === null) {
        __context = document.createElement('canvas').getContext('2d', {willReadFrequently: true});
    }
    const scale = Math.min(1, Math.max(MINIMUM_SCALE, SIZE / Math.max(width, height)));
    const w = Math.max(1, Math.ceil(width * scale));
    const h = Math.max(1, Math.ceil(height * scale));
    __context.canvas.width = w;
    __context.canvas.height = h;
    __context.drawImage(image, 0, 0, w, h);
    return getBoxOfPixels(__context.getImageData(0, 0, w, h).data, w, h);
};

/**
 * Where can the visible part of a skin be after the whirl and fisheye effects? These do the opposite of sprite.frag.
 * @param {Float32Array} box The box without effects
 * @param {number} margin Added to all sides, for smoothing between pixels
 * @param {number} fisheye u_fisheye, 1 if not used
 * @param {number} whirl u_whirl, 0 if not used
 * @param {Array<number>} result The new box. It can be larger than necessary but not smaller.
 */
const distortBox = (box, margin, fisheye, whirl, result) => {
    // From here on, the center is 0 and the edges are -1 and 1.
    let left = ((box[0] - margin) * 2) - 1;
    let top = ((box[1] - margin) * 2) - 1;
    let right = ((box[2] + margin) * 2) - 1;
    let bottom = ((box[3] + margin) * 2) - 1;

    if (fisheye !== 1) {
        // The shader reads a pixel with distance d from the center at pow(d, fisheye), if d is less than 1. So
        // something at distance r is visible at pow(r, 1 / fisheye), which is r multiplied by pow(r, 1 / fisheye - 1).
        // That factor either only grows or only shrinks with the distance, so the nearest and farthest points of the
        // box have the smallest and largest one.
        if (fisheye <= 0) {
            // Everything shows the same circle.
            result[0] = result[1] = 0;
            result[2] = result[3] = 1;
            return;
        }
        const nearX = Math.max(left, -right, 0);
        const nearY = Math.max(top, -bottom, 0);
        const near = Math.min(1, Math.hypot(nearX, nearY));
        const far = Math.min(1, Math.hypot(Math.max(-left, right), Math.max(-top, bottom)));
        const exponent = (1 / fisheye) - 1;
        const factorNear = Math.pow(near, exponent);
        const factorFar = Math.pow(far, exponent);
        // Infinite if the box contains the center and the effect is above 0. Nothing gets farther away than the edge
        // of the circle though.
        const smallest = Math.min(factorNear, factorFar);
        const largest = Math.max(factorNear, factorFar);
        const grow = value => (Number.isFinite(largest) ? value * largest : Math.sign(value));
        left = left < 0 ? Math.min(left, Math.max(-1, grow(left))) : left * smallest;
        top = top < 0 ? Math.min(top, Math.max(-1, grow(top))) : top * smallest;
        right = right > 0 ? Math.max(right, Math.min(1, grow(right))) : right * smallest;
        bottom = bottom > 0 ? Math.max(bottom, Math.min(1, grow(bottom))) : bottom * smallest;
    }

    if (whirl !== 0) {
        // Points move around the center, but stay at the same distance.
        const distance = Math.hypot(Math.max(-left, right), Math.max(-top, bottom));
        left = Math.min(left, -distance);
        top = Math.min(top, -distance);
        right = Math.max(right, distance);
        bottom = Math.max(bottom, distance);
    }

    result[0] = Math.max(0, (left + 1) / 2);
    result[1] = Math.max(0, (top + 1) / 2);
    result[2] = Math.min(1, (right + 1) / 2);
    result[3] = Math.min(1, (bottom + 1) / 2);
};

module.exports = {getBoxOfPixels, getBoxOfImage, distortBox};
