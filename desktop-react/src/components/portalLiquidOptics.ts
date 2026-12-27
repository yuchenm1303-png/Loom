import { liquidFragmentShader, liquidVertexShader } from "./portalLiquidShader";

export { liquidFragmentShader, liquidVertexShader };

export const LIQUID_OPTICS = {
  /** How far the rim reaches into the page, in CSS pixels. */
  reach: 25.3,
  /** How far red and blue come apart at the rim, in CSS pixels along the longer side of the captured region. */
  fringe: 0.624,
} as const;

const uniformNames = ["u_page", "u_view", "u_center", "u_size", "u_fringe", "u_reach", "u_ratio", "u_pixel"] as const;
type UniformName = typeof uniformNames[number];

/**
 * Feeds the lens shader. It counts in pixels of the screen from the top left of
 * the captured region, so the same settings look the same on every screen; the
 * canvas may be drawn finer than the screen.
 */
export function createLensRenderer(gl: WebGLRenderingContext, program: WebGLProgram) {
  const places = Object.fromEntries(uniformNames.map(name => [name, gl.getUniformLocation(program, name)])) as Record<UniformName, WebGLUniformLocation | null>;

  return ({ roiWidth, roiHeight, centerX, centerY, width, height, reach, screenDpr }: {
    roiWidth: number; roiHeight: number; centerX: number; centerY: number;
    width: number; height: number; reach: number; screenDpr: number;
  }) => {
    const viewWidth = Math.max(1, Math.round(roiWidth * screenDpr));
    const viewHeight = Math.max(1, Math.round(roiHeight * screenDpr));
    const { drawingBufferWidth: across, drawingBufferHeight: down } = gl;
    const fringe = LIQUID_OPTICS.fringe * screenDpr / Math.max(roiWidth, roiHeight);
    gl.useProgram(program);
    gl.uniform1i(places.u_page, 0);
    gl.uniform2f(places.u_view, viewWidth, viewHeight);
    gl.uniform2f(places.u_center, centerX / roiWidth * viewWidth, centerY / roiHeight * viewHeight);
    gl.uniform2f(places.u_size, width * screenDpr, height * screenDpr);
    gl.uniform2f(places.u_fringe, fringe * roiWidth, fringe * roiHeight);
    gl.uniform1f(places.u_reach, reach * screenDpr);
    gl.uniform1f(places.u_ratio, screenDpr);
    gl.uniform1f(places.u_pixel, viewWidth / across);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // Only the lens itself: nothing comes of the shader elsewhere.
    const x = across / roiWidth, y = down / roiHeight;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(Math.floor((centerX - width / 2 - 1) * x), Math.floor((roiHeight - centerY - height / 2 - 1) * y),
      Math.ceil((width + 2) * x) + 1, Math.ceil((height + 2) * y) + 1);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  };
}
