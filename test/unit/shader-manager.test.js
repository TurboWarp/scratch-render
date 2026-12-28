const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');

global.window = {};
global.document = {
    createElement: () => ({getContext: () => {}})
};

// Same as webpack's ?raw
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
    return resolve.call(this, request.replace(/\?raw$/, ''), ...args);
};
for (const type of ['.vert', '.frag']) {
    require.extensions[type] = (module, file) => {
        module.exports = fs.readFileSync(file, 'utf8');
    };
}

const ShaderManager = require('../../src/ShaderManager');

/**
 * @param {boolean} works Whether programs can be linked
 * @returns {{gl: object, calls: string[]}}
 */
const makeContext = works => {
    const calls = [];
    const gl = new Proxy({}, {
        get: (_, name) => {
            if (/^[A-Z]/.test(name)) return name;
            return (...args) => {
                calls.push(name);
                if (name === 'getProgramParameter') {
                    if (args[1] === 'LINK_STATUS') return works;
                    return 0;
                }
                if (name === 'getShaderParameter') return works;
                if (name.startsWith('create')) return {};
                if (name.startsWith('getActive')) return [];
                if (name === 'getShaderInfoLog' || name === 'getProgramInfoLog') return 'some error';
                return null;
            };
        }
    });
    return {gl, calls};
};

const {DRAW_MODE} = ShaderManager;

test('prepared shaders do not wait', () => {
    const {gl, calls} = makeContext(true);
    const manager = new ShaderManager(gl);
    manager.prepareShader(DRAW_MODE.default, 0);
    assert.ok(!calls.some(i => i.startsWith('get')));
    assert.equal(calls.filter(i => i === 'linkProgram').length, 1);
    // Once is enough
    manager.prepareShader(DRAW_MODE.default, 0);
    const shader = manager.getShader(DRAW_MODE.default, 0);
    manager.prepareShader(DRAW_MODE.default, 0);
    assert.equal(calls.filter(i => i === 'linkProgram').length, 1);
    assert.equal(manager.getShader(DRAW_MODE.default, 0), shader);

    // Others are compiled when they are used
    manager.getShader(DRAW_MODE.default, 1);
    manager.getShader(DRAW_MODE.line, 0);
    assert.equal(calls.filter(i => i === 'linkProgram').length, 3);
});

test('prepared shaders that do not work', t => {
    const {gl, calls} = makeContext(false);
    const manager = new ShaderManager(gl);
    manager.prepareShader(DRAW_MODE.default, 0);
    t.mock.method(console, 'error', () => {});
    assert.throws(() => manager.getShader(DRAW_MODE.default, 0), /Failed to compile shader/);
    assert.ok(calls.includes('deleteProgram'));
});

test('extensions can still replace _buildShader', () => {
    const {gl} = makeContext(true);
    const manager = new ShaderManager(gl);
    manager.prepareShader(DRAW_MODE.default, 0);
    manager._buildShader = () => 'other';
    assert.equal(manager.getShader(DRAW_MODE.default, 0), 'other');
});
