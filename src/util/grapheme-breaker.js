// Based on grapheme-breaker 0.3.2 by Devon Govett
// https://github.com/foliojs/grapheme-breaker
//
// Copyright 2015 Devon Govett
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation
// the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
// permit persons to whom the Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or substantial portions of
// the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
// THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
// TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

const {UnicodeTrie} = require('unicode-trie');
const classTrieData = require('./grapheme-breaker-data');

const CR = 1;
const LF = 2;
const Control = 3;
const Extend = 4;
const Regional_Indicator = 5;
const SpacingMark = 6;
const L = 7;
const V = 8;
const T = 9;
const LV = 10;
const LVT = 11;

const classTrie = new UnicodeTrie(classTrieData);

const codePointAt = (str, idx) => {
    const code = str.charCodeAt(idx);

    if (code >= 0xD800 && code <= 0xDBFF) {
        const low = str.charCodeAt(idx + 1);
        if (low >= 0xDC00 && low <= 0xDFFF) {
            return ((code - 0xD800) * 0x400) + (low - 0xDC00) + 0x10000;
        }
        return code;
    }

    if (code >= 0xDC00 && code <= 0xDFFF) {
        const hi = str.charCodeAt(idx - 1);
        if (hi >= 0xD800 && hi <= 0xDBFF) {
            return ((hi - 0xD800) * 0x400) + (code - 0xDC00) + 0x10000;
        }
        return code;
    }

    return code;
};

const shouldBreak = (previous, current) => {
    if (previous === CR && current === LF) return false;
    if (previous === Control || previous === CR || previous === LF) return true;
    if (current === Control || current === CR || current === LF) return true;
    if (previous === L && (current === L || current === V || current === LV || current === LVT)) return false;
    if ((previous === LV || previous === V) && (current === V || current === T)) return false;
    if ((previous === LVT || previous === T) && current === T) return false;
    if (previous === Regional_Indicator && current === Regional_Indicator) return false;
    if (current === Extend) return false;
    if (current === SpacingMark) return false;
    return true;
};

const nextBreak = (string, index = 0) => {
    if (index < 0) {
        return 0;
    }
    if (index >= string.length - 1) {
        return string.length;
    }

    let prev = classTrie.get(codePointAt(string, index));
    for (let i = index + 1; i < string.length; i++) {
        const before = string.charCodeAt(i - 1);
        const at = string.charCodeAt(i);
        if (before >= 0xD800 && before <= 0xDBFF && at >= 0xDC00 && at <= 0xDFFF) {
            continue;
        }

        const next = classTrie.get(codePointAt(string, i));
        if (shouldBreak(prev, next)) {
            return i;
        }
        prev = next;
    }

    return string.length;
};

module.exports = {
    nextBreak
};
