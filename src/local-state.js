/** Versioned, bounded, best-effort local UI state. Never stores private chat. */
const PREFIX = 'reveal-peerjs:v1:';
const TTL = 30 * 24 * 60 * 60 * 1000;

function storage() {
  try { return globalThis.localStorage; } catch { return null; }
}

function scopedKey(room, kind) {
  // Hashing avoids placing an arbitrary room URL (including query tokens) in a key.
  const value = String(room || 'default');
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${PREFIX}${(hash >>> 0).toString(16)}:${kind}`;
}

export function loadLocalState(room, kind) {
  try {
    const raw = storage()?.getItem(scopedKey(room, kind));
    if (!raw || raw.length > 4096) return null;
    const envelope = JSON.parse(raw);
    if (envelope?.version !== 1 || !Number.isFinite(envelope.expires)
      || envelope.expires <= Date.now() || envelope.expires > Date.now() + TTL
      || typeof envelope.value !== 'object' || !envelope.value || Array.isArray(envelope.value)) return null;
    return envelope.value;
  } catch { return null; }
}

export function saveLocalState(room, kind, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const raw = JSON.stringify({ version: 1, expires: Date.now() + TTL, value });
    if (raw.length > 4096) return false;
    storage()?.setItem(scopedKey(room, kind), raw);
    return Boolean(storage());
  } catch { return false; }
}

export function clearLocalState(room) {
  try {
    const store = storage();
    if (!store) return false;
    for (const kind of ['draft', 'ui']) store.removeItem(scopedKey(room, kind));
    store.removeItem(scopedKey('global', 'settings'));
    store.removeItem('reveal-peerjs-settings');
    return true;
  } catch { return false; }
}
