import { test, expect } from '@playwright/test';
import { loadLocalState, saveLocalState, clearLocalState } from '../src/local-state.js';
import { loadSettings, saveSettings } from '../src/settings.js';

// Real Chromium WebRTC data channels with in-process SDP exchange. The exchange
// is signaling only: application messages travel exclusively through SCTP.
// This deliberately does not prove PeerJS's public signaling service works.
async function openRtcPeer(context, id, hub = false) {
  const page = await context.newPage();
  await page.goto('/e2e/fixtures/hub-sync-harness.html?rtc-room');
  await page.evaluate(async ({ id, hub }) => {
    const { LobbyNetwork } = await import('/src/networking.js');
    const { LobbyPanel } = await import('/src/lobby-panel.js');
    const network = new LobbyNetwork();
    network.lobbyId = 'rtc-hub';
    network.myId = id;
    network.isHub = hub;
    network.myUser = { id, username: id, color: '#4fc3f7', isHub: hub, number: hub ? 0 : 1 };
    if (hub) network.users.set(id, { ...network.myUser, conn: null });
    const panel = new LobbyPanel(network, { goOffline: false });
    panel.show();
    network.on('chat', () => panel.updateChat());
    network.on('user-list', () => panel.updateUsers());
    const rtc = new RTCPeerConnection({ iceServers: [] });
    window.__rtcPeer = { rtc, network, panel, channels: [] };
  }, { id, hub });
  return page;
}

async function connectRtcPeers(hub, visitor) {
  await hub.evaluate(() => {
    const state = window.__rtcPeer;
    state.rtc.ondatachannel = ({ channel }) => {
      const conn = {
        peer: 'alice', open: false,
        callbacks: new Map(),
        on(name, callback) { this.callbacks.set(name, callback); },
        send(payload) { channel.send(JSON.stringify(payload)); },
      };
      channel.onmessage = ({ data }) => conn.callbacks.get('data')?.(JSON.parse(data));
      channel.onopen = () => { conn.open = true; conn.callbacks.get('open')?.(); };
      channel.onclose = () => { conn.open = false; conn.callbacks.get('close')?.(); };
      state.channels.push(channel);
      state.network._handleHubConnection(conn);
    };
  });
  await visitor.evaluate(() => {
    const state = window.__rtcPeer;
    const channel = state.rtc.createDataChannel('peerjs-data');
    const conn = {
      peer: 'rtc-hub', open: false,
      callbacks: new Map(),
      on(name, callback) { this.callbacks.set(name, callback); },
      send(payload) { channel.send(JSON.stringify(payload)); },
    };
    channel.onmessage = ({ data }) => state.network._handleIncomingMessage(JSON.parse(data), conn, 'rtc-hub');
    channel.onopen = () => {
      conn.open = true;
      state.network.connections.set('rtc-hub', conn);
      conn.send({ type: 'join', payload: { username: 'alice', color: '#4fc3f7' } });
    };
    channel.onclose = () => { conn.open = false; };
    state.channels.push(channel);
  });
  const offer = await visitor.evaluate(async () => {
    const pc = window.__rtcPeer.rtc;
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve => pc.iceGatheringState === 'complete' ? resolve() : pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') resolve();
    }));
    return pc.localDescription.toJSON();
  });
  const answer = await hub.evaluate(async offer => {
    const pc = window.__rtcPeer.rtc;
    await pc.setRemoteDescription(offer);
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise(resolve => pc.iceGatheringState === 'complete' ? resolve() : pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') resolve();
    }));
    return pc.localDescription.toJSON();
  }, offer);
  await visitor.evaluate(answer => window.__rtcPeer.rtc.setRemoteDescription(answer), answer);
  await expect.poll(() => hub.evaluate(() => window.__rtcPeer.network.users.has('alice'))).toBe(true);
}

test('real in-browser WebRTC/SCTP peer transport delivers chat to hub and rejects markup', async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const hub = await openRtcPeer(context, 'rtc-hub', true);
    const visitor = await openRtcPeer(context, 'alice');
    await connectRtcPeers(hub, visitor);
    await visitor.locator('#rpjs-chat-input').fill('RTC <img src=x onerror=alert(1)>');
    await visitor.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect(hub.locator('#rpjs-chat-messages')).toContainText('RTC <img');
    await expect(hub.locator('#rpjs-chat-messages img')).toHaveCount(0);
    expect(await hub.evaluate(() => window.__rtcPeer.rtc.connectionState)).toBe('connected');
    await visitor.evaluate(() => window.__rtcPeer.rtc.close());
    await expect.poll(() => visitor.evaluate(() => window.__rtcPeer.rtc.connectionState)).toBe('closed');
  } finally { await context.close(); }
});

// Separate real Chromium documents; the relay is deliberately deterministic and
// does not claim to exercise PeerJS signaling or a deployed signaling server.
async function openBrowserPeer(context, id, username, room = 'room-a') {
  const page = await context.newPage();
  await page.goto(`/e2e/fixtures/hub-sync-harness.html?room=${room}`);
  await page.waitForFunction(() => !!window.__rpjsHubSync);
  await page.evaluate(async ({ id, username }) => {
    const { LobbyPanel } = await import('/src/lobby-panel.js');
    const network = {
      myId: id,
      myUser: { id, username, color: '#4fc3f7' },
      chatMessages: [],
      users: [],
      sent: [],
      getUserList() { return this.users; },
      sendChat(text, target) { this.sent.push({ text, target }); },
    };
    const panel = new LobbyPanel(network, { goOffline: false });
    panel.show();
    window.__chatPeer = { network, panel };
  }, { id, username });
  return page;
}

async function setBrowserPeers(pages, users) {
  await Promise.all(pages.map(page => page.evaluate(users => {
    window.__chatPeer.network.users = users;
    window.__chatPeer.panel.updateUsers();
  }, users)));
}

async function relayBrowserChat(sender, recipients, { duplicate = false } = {}) {
  const { text, target } = await sender.evaluate(() => window.__chatPeer.network.sent.shift());
  const author = await sender.evaluate(() => window.__chatPeer.network.myUser);
  const message = { from: author.id, username: author.username, color: author.color, text, private: !!target, to: target };
  for (const recipient of recipients) {
    const id = await recipient.evaluate(() => window.__chatPeer.network.myId);
    if (target && id !== target && id !== author.id) continue;
    await recipient.evaluate(({ message, duplicate }) => {
      const peer = window.__chatPeer;
      peer.network.chatMessages.push(message);
      if (duplicate) peer.network.chatMessages.push(message);
      peer.panel.updateChat();
    }, { message, duplicate });
  }
}

test.describe('real Chromium documents with deterministic in-test relay', () => {
  test('public, private, late join and markup remain isolated between browser peers', async ({ browser }) => {
    const context = await browser.newContext();
    try {
      const hub = await openBrowserPeer(context, 'hub', 'Hub');
      const alice = await openBrowserPeer(context, 'alice', 'Alice');
      const bob = await openBrowserPeer(context, 'bob', 'Bob');
      const users = ['hub', 'alice', 'bob'].map(id => ({ id, username: id, color: '#4fc3f7', isHub: id === 'hub' }));
      await setBrowserPeers([hub, alice, bob], users);

      await alice.locator('#rpjs-chat-input').fill('public <img src=x onerror=alert(1)>');
      await alice.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
      await relayBrowserChat(alice, [hub, alice, bob]);
      await expect(bob.locator('.rpjs-chat-text')).toHaveText('public <img src=x onerror=alert(1)>');
      await expect(bob.locator('.rpjs-chat-text img')).toHaveCount(0);

      await alice.locator('[data-peer-id="bob"].rpjs-user-item').click();
      await alice.locator('#rpjs-chat-input').fill('only Bob');
      await alice.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
      await relayBrowserChat(alice, [hub, alice, bob]);
      await expect(bob.locator('.rpjs-chat-msg-private')).toContainText('only Bob');
      await expect(hub.locator('#rpjs-chat-messages')).not.toContainText('only Bob');

      const late = await openBrowserPeer(context, 'late', 'Late');
      await setBrowserPeers([hub, alice, bob, late], [...users, { id: 'late', username: 'late', color: '#4fc3f7' }]);
      await late.evaluate(history => {
        window.__chatPeer.network.chatMessages = history;
        window.__chatPeer.panel.updateChat();
      }, await hub.evaluate(() => window.__chatPeer.network.chatMessages));
      await expect(late.locator('#rpjs-chat-messages')).toContainText('public <img');
      await expect(late.locator('#rpjs-chat-messages')).not.toContainText('only Bob');
    } finally { await context.close(); }
  });

  test('offline sending is rejected without silently clearing the pending input', async ({ browser }) => {
    const context = await browser.newContext();
    try {
      const page = await openBrowserPeer(context, 'alice', 'Alice');
      await page.evaluate(() => { window.__chatPeer.network.myId = null; });
      await page.locator('#rpjs-chat-input').fill('retain me');
      await page.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
      await expect(page.locator('.rpjs-chat-system')).toContainText('not sent');
      await expect(page.locator('#rpjs-chat-input')).toHaveValue('retain me');
      expect(await page.evaluate(() => window.__chatPeer.network.sent)).toEqual([]);
    } finally { await context.close(); }
  });
});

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
