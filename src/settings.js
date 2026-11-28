/**
 * Settings manager with localStorage persistence
 */

const STORAGE_KEY = 'reveal-peerjs-settings';
import { loadLocalState, saveLocalState } from './local-state.js';

const DEFAULTS = {
  username: '',
  color: '#4fc3f7',
  arenaCharacter: 'vanguard',
  darkMode: false,
  highContrast: false,
  goOffline: false,
};

export function loadSettings() {
  const current = loadLocalState('global', 'settings');
  if (current) return normalizeSettings(current);
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      return normalizeSettings(JSON.parse(stored));
    }
  } catch (e) {
    // ignore
  }
  return { ...DEFAULTS };
}

function normalizeSettings(value) {
  const data = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    username: typeof data.username === 'string' ? data.username.slice(0, 24) : DEFAULTS.username,
    color: typeof data.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(data.color) ? data.color : DEFAULTS.color,
    arenaCharacter: ['vanguard', 'scout', 'medic', 'engineer'].includes(data.arenaCharacter) ? data.arenaCharacter : DEFAULTS.arenaCharacter,
    darkMode: data.darkMode === true,
    highContrast: data.highContrast === true,
    goOffline: data.goOffline === true,
  };
}

export function saveSettings(settings) {
  const normalized = normalizeSettings(settings);
  saveLocalState('global', 'settings', normalized);
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (e) {
    // ignore
  }
}

export { DEFAULTS, STORAGE_KEY };
