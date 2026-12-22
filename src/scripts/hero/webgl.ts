// A software renderer can also name a hardware GPU.
export const SOFTWARE_GL = /swiftshader|llvmpipe|softpipe|software|basic render/i;

/** Browsers cap live contexts. Release the probe before the scene can ask for its own. */
function probe(accept: (gl: WebGL2RenderingContext) => boolean): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return false;
    try {
      return accept(gl);
    } finally {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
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
