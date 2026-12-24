import { describe, it, expect } from 'vitest';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/ui/Settings.js';

function memoryStorage(initial) {
  const data = new Map(initial === undefined ? [] : [['echoShift.settings', initial]]);
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
  };
}

describe('settings', () => {
  it('defaults graphics to auto', () => {
    expect(DEFAULT_SETTINGS.graphics).toBe('auto');
    expect(loadSettings(memoryStorage())).toEqual({ master: 0.8, music: 0.6, sensitivity: 1, graphics: 'auto', showFps: false, sharpness: '1x' });
  });

  it('round-trips every graphics option', () => {
    for (const graphics of ['auto', 'low', 'medium', 'high', 'ultra']) {
      const storage = memoryStorage();
      saveSettings({ ...DEFAULT_SETTINGS, graphics }, storage);
      expect(loadSettings(storage).graphics).toBe(graphics);
    }
  });

  it('rejects invalid graphics values', () => {
    for (const bad of ['LOW', 'potato', '', 3, null, true, {}, ['high']]) {
      const storage = memoryStorage(JSON.stringify({ graphics: bad }));
      expect(loadSettings(storage).graphics).toBe('auto');
    }
  });

  it('keeps numeric validation unchanged', () => {
    const ok = loadSettings(memoryStorage(JSON.stringify({ master: 0.2, music: 0.1, sensitivity: 2.5 })));
    expect(ok).toMatchObject({ master: 0.2, music: 0.1, sensitivity: 2.5, graphics: 'auto' });
    const raw = '{"master":"loud","music":null,"sensitivity":1e999,"graphics":"high"}';
    expect(loadSettings(memoryStorage(raw))).toEqual({ master: 0.8, music: 0.6, sensitivity: 1, graphics: 'high', showFps: false, sharpness: '1x' });
  });

  it('loads settings saved before graphics existed', () => {
    const old = memoryStorage(JSON.stringify({ master: 0.5, music: 0.5, sensitivity: 1.5 }));
    expect(loadSettings(old)).toEqual({ master: 0.5, music: 0.5, sensitivity: 1.5, graphics: 'auto', showFps: false, sharpness: '1x' });
  });

  it('defaults sharpness to normal', () => {
    expect(DEFAULT_SETTINGS.sharpness).toBe('1x');
  });

  it('round-trips every sharpness option', () => {
    for (const sharpness of ['1x', '1.5x']) {
      const storage = memoryStorage();
      saveSettings({ ...DEFAULT_SETTINGS, sharpness }, storage);
      expect(loadSettings(storage).sharpness).toBe(sharpness);
    }
  });

  it('rejects invalid sharpness values', () => {
    for (const bad of ['1.5', '2x', 'auto', '', 1.5, null, true, {}, ['1.5x']]) {
      const storage = memoryStorage(JSON.stringify({ sharpness: bad }));
      expect(loadSettings(storage).sharpness).toBe('1x');
    }
  });

  it('loads settings saved before sharpness existed', () => {
    const saved = { master: 0.5, music: 0.4, sensitivity: 1.5, graphics: 'ultra', showFps: true };
    expect(loadSettings(memoryStorage(JSON.stringify(saved)))).toEqual({ ...saved, sharpness: '1x' });
  });

  it('defaults showFps to off', () => {
    expect(DEFAULT_SETTINGS.showFps).toBe(false);
  });

  it('round-trips showFps', () => {
    for (const showFps of [true, false]) {
      const storage = memoryStorage();
      saveSettings({ ...DEFAULT_SETTINGS, showFps }, storage);
      expect(loadSettings(storage).showFps).toBe(showFps);
    }
  });

  it('ignores non-boolean showFps values', () => {
    for (const bad of ['true', 1, 0, null, {}, ['x']]) {
      const storage = memoryStorage(JSON.stringify({ showFps: bad }));
      expect(loadSettings(storage).showFps).toBe(false);
    }
  });

  it('does not accept booleans for numeric or enum settings', () => {
    const storage = memoryStorage(JSON.stringify({ master: true, graphics: true, showFps: true }));
    expect(loadSettings(storage)).toEqual({ ...DEFAULT_SETTINGS, showFps: true });
  });

  it('falls back to defaults on corrupt storage', () => {
    expect(loadSettings(memoryStorage('{not json'))).toEqual({ ...DEFAULT_SETTINGS });
    expect(loadSettings(memoryStorage('null'))).toEqual({ ...DEFAULT_SETTINGS });
    expect(loadSettings(null)).toEqual({ ...DEFAULT_SETTINGS });
  });
});
