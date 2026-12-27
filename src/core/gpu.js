/** Which graphics card the page runs on, for the menu's tip and the bench report. */

/** What WebGL says it draws with: the unmasked string where the browser gives it, else the plain one. '' if neither. */
export function readGpu(gl) {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
  } catch {
    return '';
  }
}

/** `text` split at the commas that are outside every bracket. */
function fields(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (text[i] === ',' && depth === 0) {
      out.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(text.slice(from).trim());
  return out;
}

/**
 * The card's own name out of that string: without ANGLE's wrapping, the driver interface, device ids and trademark
 * signs. '' when the browser hides it.
 */
export function gpuName(raw) {
  // Firefox rounds cards to a family and says so.
  let name = String(raw ?? '').trim().replace(/,? or similar$/i, '');
  // ANGLE (vendor, card, interface), or in older browsers just ANGLE (card).
  const angle = /^ANGLE \((.*)\)$/.exec(name);
  if (angle) {
    const parts = fields(angle[1]);
    name = parts[1] ?? parts[0];
  }
  name = name
    .replace(/^Vulkan [\d.]+ \((.*)\)$/, '$1')
    .replace(/^ANGLE Metal Renderer: /, '')
    .replace(/\s*\(0x[0-9a-f]+\)/gi, '')
    .replace(/\s+Direct3D.*$/i, '')
    .replace(/\/(PCIe|SSE2).*$/i, '')
    .replace(/\((R|TM|C)\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(webkit webgl|generic renderer|unknown.*|mozilla)$/i.test(name) ? '' : name;
}

/** Whether the page runs on Windows, by its user agent. False where there is none. */
export function isWindows(nav = globalThis.navigator) {
  return /Windows/.test(nav?.userAgent ?? '');
}
