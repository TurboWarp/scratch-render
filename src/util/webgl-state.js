/** Things that are on or off, and whether they have to be on for drawing on the pen layer. */
const CAPABILITIES = {
    BLEND: true,
    CULL_FACE: false,
    DEPTH_TEST: false,
    RASTERIZER_DISCARD: false,
    SCISSOR_TEST: false,
    STENCIL_TEST: false
};

/**
 * Save the WebGL state that drawing on the pen layer changes or depends on, and set the parts that this renderer always
 * expects. This is slow. Only use it if something else is using the context right now.
 * @param {WebGL2RenderingContext} gl The context
 * @param {number} units Number of texture units that will be changed
 * @returns {function(): void} Call this to restore the state.
 */
const saveWebGLState = (gl, units) => {
    const get = name => gl.getParameter(gl[name]);

    const program = get('CURRENT_PROGRAM');
    const vertexArray = get('VERTEX_ARRAY_BINDING');
    const arrayBuffer = get('ARRAY_BUFFER_BINDING');
    const drawFramebuffer = get('DRAW_FRAMEBUFFER_BINDING');
    const readFramebuffer = get('READ_FRAMEBUFFER_BINDING');
    const viewport = get('VIEWPORT');
    const clearColor = get('COLOR_CLEAR_VALUE');
    const colorMask = get('COLOR_WRITEMASK');
    const blendFunction = ['BLEND_SRC_RGB', 'BLEND_DST_RGB', 'BLEND_SRC_ALPHA', 'BLEND_DST_ALPHA'].map(get);
    const blendEquation = ['BLEND_EQUATION_RGB', 'BLEND_EQUATION_ALPHA'].map(get);
    const enabled = Object.keys(CAPABILITIES).map(name => gl.isEnabled(gl[name]));
    const activeTexture = get('ACTIVE_TEXTURE');
    const textures = [];
    const samplers = [];
    for (let i = 0; i < units; i++) {
        gl.activeTexture(gl.TEXTURE0 + i);
        textures.push(get('TEXTURE_BINDING_2D'));
        samplers.push(get('SAMPLER_BINDING'));
    }

    const setCapabilities = isEnabled => {
        Object.keys(CAPABILITIES).forEach((name, i) => {
            if (isEnabled(name, i)) {
                gl.enable(gl[name]);
            } else {
                gl.disable(gl[name]);
            }
        });
    };
    setCapabilities(name => CAPABILITIES[name]);
    gl.colorMask(true, true, true, true);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.blendEquation(gl.FUNC_ADD);

    return () => {
        gl.useProgram(program);
        gl.bindVertexArray(vertexArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, arrayBuffer);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFramebuffer);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFramebuffer);
        gl.viewport(...viewport);
        gl.clearColor(...clearColor);
        gl.colorMask(...colorMask);
        gl.blendFuncSeparate(...blendFunction);
        gl.blendEquationSeparate(...blendEquation);
        setCapabilities((_, i) => enabled[i]);
        for (let i = 0; i < units; i++) {
            gl.activeTexture(gl.TEXTURE0 + i);
            gl.bindTexture(gl.TEXTURE_2D, textures[i]);
            gl.bindSampler(i, samplers[i]);
        }
        gl.activeTexture(activeTexture);
    };
};

module.exports = saveWebGLState;
