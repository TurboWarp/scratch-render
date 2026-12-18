const {test} = require('node:test');
const assert = require('node:assert/strict');

const {rgbToHsv, hsvToRgb} = require('../../src/util/color-conversions');

const assertColorsAlmostEqual = (found, wanted, message) => {
    const foundArray = Array.from(found);
    const fullMessage = `${message}: found ${JSON.stringify(foundArray)}, wanted ${JSON.stringify(wanted)}`;
    assert.equal(foundArray.length, wanted.length, fullMessage);
    for (let i = 0; i < foundArray.length; i++) {
        // smallest meaningful difference--detects changes in hue value after rounding
        assert.ok(Math.abs(foundArray[i] - wanted[i]) < 0.5 / 360, fullMessage);
    }
};

test('RGB to HSV', () => {
    const dst = [0, 0, 0];
    assertColorsAlmostEqual(rgbToHsv([255, 255, 255], dst), [0, 0, 1], 'white');
    assertColorsAlmostEqual(rgbToHsv([0, 0, 0], dst), [0, 0, 0], 'black');
    assertColorsAlmostEqual(rgbToHsv([127, 127, 127], dst), [0, 0, 0.498], 'grey');
    assertColorsAlmostEqual(rgbToHsv([255, 255, 0], dst), [0.167, 1, 1], 'yellow');
    assertColorsAlmostEqual(rgbToHsv([1, 0, 0], dst), [0, 1, 0.00392], 'dark red');
});

test('HSV to RGB', () => {
    const dst = new Uint8ClampedArray(3);
    assertColorsAlmostEqual(hsvToRgb([0, 1, 1], dst), [255, 0, 0], 'red');
    assertColorsAlmostEqual(hsvToRgb([1, 1, 1], dst), [255, 0, 0], 'red (hue of 1)');
    assertColorsAlmostEqual(hsvToRgb([0.5, 1, 1], dst), [0, 255, 255], 'cyan');
    assertColorsAlmostEqual(hsvToRgb([1.5, 1, 1], dst), [0, 255, 255], 'cyan (hue of 1.5)');
    assertColorsAlmostEqual(hsvToRgb([0, 0, 0], dst), [0, 0, 0], 'black');
    assertColorsAlmostEqual(hsvToRgb([0.5, 1, 0], dst), [0, 0, 0], 'black (with hue and saturation)');
    assertColorsAlmostEqual(hsvToRgb([0, 1, 0.00392], dst), [1, 0, 0], 'dark red');
});
