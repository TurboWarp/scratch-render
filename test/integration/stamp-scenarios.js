/* global ImageData, document */

/**
 * Runs in the browser. Does the same things with and without drawing stamps in batches, which has to look the same.
 * @param {Function} Renderer RenderWebGL
 * @returns {Promise<Array<{name: string, differentPixels: number, errors: Array<number>, other: any}>>} For each
 * scenario: how many pixels of the pen layer are different, WebGL errors with and without batches, and what the
 * scenario returned with batches.
 */
const runStampScenarios = async Renderer => {
    const createSolid = (size, r, g, b) => {
        const data = new ImageData(size, size);
        for (let i = 0; i < data.data.length; i += 4) {
            data.data.set([r, g, b, 255], i);
        }
        return data;
    };

    const setup = async useBatches => {
        const renderer = new Renderer(document.createElement('canvas'));
        const gl = renderer.gl;
        renderer.setLayerGroupOrdering(['background', 'pen', 'sprite']);
        const penSkin = renderer.createPenSkin();
        const penDrawable = renderer.createDrawable('pen');
        renderer.updateDrawableSkinId(penDrawable, penSkin);
        const add = (data, group = 'sprite') => {
            const drawable = renderer.createDrawable(group);
            renderer.updateDrawableSkinId(drawable, renderer.createBitmapSkin(data, 1));
            return drawable;
        };
        if (useBatches) {
            // The shader compiles in the background.
            for (let i = 0; i < 500 && !renderer.canUseSpriteBatcher; i++) {
                renderer.dirty = true;
                renderer.draw();
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            if (!renderer.canUseSpriteBatcher) throw new Error('Batches are not available');
        } else {
            renderer.spriteBatcher = null;
            renderer.canUseSpriteBatcher = false;
        }
        const readPen = () => {
            const skin = renderer._allSkins[penSkin];
            renderer._doExitDrawRegion();
            const [width, height] = skin._size;
            const pixels = new Uint8Array(width * height * 4);
            gl.bindFramebuffer(gl.FRAMEBUFFER, skin.framebufferInfo.framebuffer);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            return pixels;
        };
        return {renderer, gl, penSkin, add, readPen};
    };

    const countPixels = pixels => {
        let count = 0;
        for (let i = 3; i < pixels.length; i += 4) {
            if (pixels[i] !== 0) count++;
        }
        return count;
    };

    const scenarios = {};

    // If the convex hull is known, stamps are clipped to its bounds.
    const testBounds = (options, checkCount) => ({renderer, penSkin, add, readPen}) => {
        const a = add(createSolid(4, 0, 255, 0));
        renderer.setUseHighQualityRender(!!options.quality);
        renderer.updateDrawablePosition(a, options.position || [0, 0]);
        renderer.updateDrawableDirectionScale(a, options.direction || 90, [options.size, options.size]);
        for (const effect of Object.keys(options.effects || {})) {
            renderer.updateDrawableEffect(a, effect, options.effects[effect]);
        }
        renderer.getBounds(a);
        renderer.penStamp(penSkin, a);
        if (options.otherAfter) {
            // Something without a limit in the same batch
            const b = add(createSolid(30, 255, 0, 0));
            renderer.updateDrawablePosition(b, [60, 60]);
            renderer.penStamp(penSkin, b);
        }
        return checkCount ? countPixels(readPen()) : null;
    };
    scenarios['tight bounds, 1000%'] = testBounds({size: 1000}, true);
    scenarios['tight bounds, at the edge of the stage'] = testBounds({size: 3000, position: [230, -170]});
    scenarios['tight bounds, rotated'] = testBounds({size: 1000, direction: 33});
    scenarios['tight bounds, with effects'] = testBounds({size: 1000, effects: {ghost: 40, fisheye: 60, color: 70}});
    scenarios['tight bounds, high quality'] = testBounds({size: 1050, position: [3.3, 7.7], quality: true});
    scenarios['tight bounds, normal stamp after it'] = testBounds({size: 1000, otherAfter: true});

    // Extensions can use the context at any time.
    const testForeignUse = action => ({renderer, gl, penSkin, add}) => {
        const a = add(createSolid(60, 0, 255, 0));
        const b = add(createSolid(60, 0, 0, 255));
        const line = {diameter: 9, color4f: [1, 0, 0, 1]};
        renderer.updateDrawablePosition(b, [20, 20]);

        const program = gl.createProgram();
        const attach = (type, source) => {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            gl.attachShader(program, shader);
        };
        attach(gl.VERTEX_SHADER, 'attribute vec2 p; void main() { gl_Position = vec4(p, 0, 1); }');
        attach(gl.FRAGMENT_SHADER, 'void main() { gl_FragColor = vec4(1, 0, 1, 1); }');
        gl.bindAttribLocation(program, 9, 'p');
        gl.linkProgram(program);
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.1, -0.1, 0.2, -0.1, 0, 0.2]), gl.STATIC_DRAW);

        renderer.penLine(penSkin, line, -100, -100, 100, 90);
        // Pen blocks leave it bound, so extensions don't have to ask us.
        const framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        renderer.penClear(penSkin);
        const results = [];
        for (let i = 0; i < 3; i++) {
            renderer.penStamp(penSkin, a);
            renderer.penLine(penSkin, line, -50, i * 10, 50, i * 20);
            renderer.penStamp(penSkin, b);
            action({renderer, gl, program, buffer, framebuffer, penSkin, results, i});
            renderer.updateDrawablePosition(a, [i * 25, -20]);
        }
        renderer.penStamp(penSkin, a);
        return results;
    };
    const setUpTriangle = ({gl, program, buffer, framebuffer}) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.enableVertexAttribArray(9);
        gl.vertexAttribPointer(9, 2, gl.FLOAT, false, 0, 0);
        gl.viewport(100, 50, 200, 200);
    };
    const finishTriangle = ({gl}) => {
        gl.disable(gl.SCISSOR_TEST);
        gl.enable(gl.BLEND);
        gl.colorMask(true, true, true, true);
        gl.disableVertexAttribArray(9);
    };
    scenarios['something else draws'] = testForeignUse(context => {
        setUpTriangle(context);
        context.gl.drawArrays(context.gl.TRIANGLES, 0, 3);
        finishTriangle(context);
    });
    scenarios['something else draws with an unusual state'] = testForeignUse(context => {
        const {gl, i} = context;
        setUpTriangle(context);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(150 + (i * 10), 0, 60, 360);
        gl.disable(gl.BLEND);
        gl.colorMask(true, false, true, true);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        finishTriangle(context);
    });
    scenarios['something else uses the skin\'s framebuffer'] = testForeignUse(context => {
        const {renderer, penSkin} = context;
        setUpTriangle({...context, framebuffer: renderer._allSkins[penSkin]._framebuffer.framebuffer});
        context.gl.drawArrays(context.gl.TRIANGLES, 0, 3);
        finishTriangle(context);
    });
    scenarios['something else reads pixels'] = testForeignUse(({gl, framebuffer, results}) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        const pixels = new Uint8Array(480 * 360 * 4);
        gl.readPixels(0, 0, 480, 360, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        results.push(pixels.reduce((hash, value) => Math.imul(hash ^ value, 16777619), 1));
    });
    scenarios['something else clears'] = testForeignUse(({gl, framebuffer, i}) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(200, 150 + (i * 9), 90, 40);
        gl.clearColor(0, 0.5, 0.5, 0.5);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
    });
    scenarios['something else draws after erase all'] = ({renderer, gl, penSkin, add}) => {
        const run = testForeignUse(context => {
            setUpTriangle(context);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            finishTriangle(context);
            if (context.i === 1) {
                renderer.penClear(penSkin);
                setUpTriangle(context);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
                finishTriangle(context);
            }
        });
        return run({renderer, gl, penSkin, add});
    };

    // The final frame can leave the pen layer in any texture unit. It must not be used when drawing on that layer.
    scenarios['pen layer was in another texture unit'] = ({renderer, penSkin, add}) => {
        add(createSolid(200, 200, 200, 0), 'background');
        const a = add(createSolid(60, 0, 255, 0));
        const b = add(createSolid(50, 0, 0, 255));
        const line = {diameter: 3, color4f: [1, 0, 0, 0.5]};
        for (let frame = 0; frame < 3; frame++) {
            renderer.penStamp(penSkin, a);
            for (let i = 0; i < 1500; i++) {
                renderer.penLine(penSkin, line, (i % 400) - 200, frame * 5, (i % 300) - 150, (i % 200) - 100);
            }
            renderer.updateDrawablePosition(b, [frame * 20, 30]);
            renderer.penStamp(penSkin, b);
            renderer.dirty = true;
            renderer.draw();
        }
    };

    scenarios['batch with only lines after the pen layer was in a texture unit'] = ({renderer, penSkin, add}) => {
        add(createSolid(200, 200, 200, 0), 'background');
        const a = add(createSolid(60, 0, 255, 0));
        const b = add(createSolid(50, 0, 0, 255));
        const line = {diameter: 3, color4f: [1, 0, 0, 0.5]};
        for (let frame = 0; frame < 3; frame++) {
            renderer.updateDrawablePosition(a, [0, 0]);
            renderer.penStamp(penSkin, a);
            renderer.penStamp(penSkin, b);
            renderer.dirty = true;
            renderer.draw();
            renderer.updateDrawablePosition(a, [600, 0]);
            renderer.penStamp(penSkin, a);
            renderer.penLine(penSkin, line, -200, frame * 5, 200, frame * 30);
            renderer.dirty = true;
            renderer.draw();
        }
    };

    const results = [];
    for (const name of Object.keys(scenarios)) {
        const outputs = [];
        for (const useBatches of [false, true]) {
            const context = await setup(useBatches);
            const other = scenarios[name](context);
            const pixels = context.readPen();
            outputs.push({other, pixels, error: context.gl.getError()});
        }
        const [expected, actual] = outputs;
        let differentPixels = expected.pixels.length === actual.pixels.length ? 0 : Infinity;
        for (let i = 0; i < expected.pixels.length; i += 4) {
            if ([0, 1, 2, 3].some(j => expected.pixels[i + j] !== actual.pixels[i + j])) differentPixels++;
        }
        results.push({
            name,
            differentPixels,
            errors: [actual.error, expected.error],
            other: actual.other,
            expectedOther: expected.other
        });
    }
    return results;
};

if (typeof module !== 'undefined') {
    module.exports = runStampScenarios;
}
