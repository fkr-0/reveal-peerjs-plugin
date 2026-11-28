import { test, expect } from '@playwright/test';
import { loadLocalState, saveLocalState, clearLocalState } from '../src/local-state.js';
import { loadSettings, saveSettings } from '../src/settings.js';

test.describe('bounded client-only storage', () => {
  let data;
  test.beforeEach(() => {
    data = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: k => data.get(k) ?? null,
        setItem: (k, v) => data.set(k, v),
        removeItem: k => data.delete(k),
      },
    });
  });
  test.afterEach(() => { delete globalThis.localStorage; });

  test('persists only room-scoped bounded public draft; clearing removes it', () => {
    expect(saveLocalState('/room-a', 'draft', { text: 'hello' })).toBe(true);
    expect(loadLocalState('/room-a', 'draft')).toEqual({ text: 'hello' });
    expect(loadLocalState('/room-b', 'draft')).toBeNull();
    expect(saveLocalState('/room-a', 'draft', { text: 'x'.repeat(5000) })).toBe(false);
    expect(loadLocalState('/room-a', 'draft')).toEqual({ text: 'hello' });
    expect(clearLocalState('/room-a')).toBe(true);
    expect(loadLocalState('/room-a', 'draft')).toBeNull();
  });

  test('rejects malformed, expired, incompatible and oversized envelopes', () => {
    saveLocalState('/room', 'draft', { text: 'safe' });
    const key = [...data.keys()][0];
    for (const value of ['{', 'x'.repeat(5000), JSON.stringify({ version: 7, expires: Date.now() + 1000, value: {} }), JSON.stringify({ version: 1, expires: Date.now() - 1, value: {} })]) {
      data.set(key, value);
      expect(loadLocalState('/room', 'draft')).toBeNull();
    }
  });

  test('fails closed on unavailable or quota-exceeded storage', () => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new Error('denied'); } });
    expect(loadLocalState('room', 'draft')).toBeNull();
    expect(saveLocalState('room', 'draft', { text: 'x' })).toBe(false);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { setItem: () => { throw new Error('quota'); } } });
    expect(saveLocalState('room', 'draft', { text: 'x' })).toBe(false);
  });

  test('normalizes preferences and excludes unexpected fields', () => {
    saveSettings({ username: '<b>x</b>', color: 'red;url(foo)', darkMode: true, token: 'private', arenaCharacter: 'invalid' });
    const saved = loadSettings();
    expect(saved.color).toBe('#4fc3f7');
    expect(saved.darkMode).toBe(true);
    expect(saved.arenaCharacter).toBe('vanguard');
    expect(saved).not.toHaveProperty('token');
    expect([...data.values()].join('')).not.toContain('private');
  });
});
