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
    expect(loadSettings(memoryStorage())).toEqual({ master: 0.8, music: 0.6, sensitivity: 1, graphics: 'auto' });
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
    expect(loadSettings(memoryStorage(raw))).toEqual({ master: 0.8, music: 0.6, sensitivity: 1, graphics: 'high' });
  });

  it('loads settings saved before graphics existed', () => {
    const old = memoryStorage(JSON.stringify({ master: 0.5, music: 0.5, sensitivity: 1.5 }));
    expect(loadSettings(old)).toEqual({ master: 0.5, music: 0.5, sensitivity: 1.5, graphics: 'auto' });
  });

  it('falls back to defaults on corrupt storage', () => {
    expect(loadSettings(memoryStorage('{not json'))).toEqual({ ...DEFAULT_SETTINGS });
    expect(loadSettings(memoryStorage('null'))).toEqual({ ...DEFAULT_SETTINGS });
    expect(loadSettings(null)).toEqual({ ...DEFAULT_SETTINGS });
  });
});
