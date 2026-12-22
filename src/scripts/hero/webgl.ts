// A software renderer can also name a hardware GPU.
export const SOFTWARE_GL = /swiftshader|llvmpipe|softpipe|software|basic render/i;

export type Graphics = 'accelerated' | 'software-or-none' | 'unknown';

/** Browsers cap live contexts. Release the probe before the scene can ask for its own. */
function check(gl: WebGL2RenderingContext, accept: (gl: WebGL2RenderingContext) => boolean): boolean {
  try {
    return accept(gl);
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

function probe(accept: (gl: WebGL2RenderingContext) => boolean): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    return gl !== null && check(gl, accept);
  } catch {
    return false;
  }
}

export function hasWebGL2(): boolean {
  return probe(() => true);
}

function phoneContextAllowed(gl: WebGL2RenderingContext): boolean {
  if (gl.isContextLost()) return false;
  // A masked or unavailable renderer tells us nothing about the phone's speed.
  try {
    const parameter = gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL;
    if (typeof parameter !== 'number' || !Number.isSafeInteger(parameter) || parameter <= 0) return true;
    const renderer: unknown = gl.getParameter(parameter);
    return typeof renderer !== 'string' || !SOFTWARE_GL.test(renderer);
  } catch {
    return true;
  }
}

export function hasPhoneWebGL2(): boolean {
  return probe(phoneContextAllowed);
}

/** A worker can lack WebGL even when the window has it. */
export function probePhoneGraphics(): Graphics {
  try {
    if (typeof OffscreenCanvas === 'undefined' || typeof WebGL2RenderingContext === 'undefined') return 'unknown';
    const canvas = new OffscreenCanvas(1, 1);
    if (typeof canvas.getContext !== 'function') return 'unknown';
    const gl = canvas.getContext('webgl2');
    if (!gl) return 'unknown';
    return check(gl, phoneContextAllowed) ? 'accelerated' : 'software-or-none';
  } catch {
    return 'unknown';
  }
}
