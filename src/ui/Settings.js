import { GRAPHICS_OPTIONS, SHARPNESS_OPTIONS } from '../render/Quality.js';

const KEY = 'echoShift.settings';

export const DEFAULT_SETTINGS = Object.freeze({ master: 0.8, music: 0.6, sensitivity: 1.0, graphics: 'auto', showFps: false, sharpness: '1x' });

/** Allowed values for string-valued settings. */
const ENUMS = Object.freeze({ graphics: GRAPHICS_OPTIONS, sharpness: SHARPNESS_OPTIONS });

export function loadSettings(storage = globalThis.localStorage) {
  const s = { ...DEFAULT_SETTINGS };
  try {
    const raw = storage?.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        const v = parsed[k];
        if (ENUMS[k]) {
          if (ENUMS[k].includes(v)) s[k] = v;
        } else if (typeof DEFAULT_SETTINGS[k] === 'boolean') {
          if (typeof v === 'boolean') s[k] = v;
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          s[k] = v;
        }
      }
    }
  } catch {
    /* corrupted or unavailable storage: fall back to defaults */
  }
  return s;
}

export function saveSettings(settings, storage = globalThis.localStorage) {
  try {
    storage?.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* storage may be disabled (private mode); settings still apply for this session */
  }
}
