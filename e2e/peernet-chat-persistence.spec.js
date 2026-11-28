import { test, expect } from '@playwright/test';
import { loadLocalState, saveLocalState, clearLocalState } from '../src/local-state.js';
import { loadSettings, saveSettings } from '../src/settings.js';

// Deterministic signaling boundary: actual PeerJS clients create their own
// WebSockets and negotiate their own native RTCPeerConnections. Only the
// PeerServer rendezvous messages are simulated here; no application payload
// is relayed by this harness. External PeerServer is covered separately.
async function installPeerJsSignaling(context) {
  let nextId = 0;
  const registered = new Map();
  const pending = new Map();
  const traffic = [];
  await context.route('**/peerjs/id?**', route => route.fulfill({
    status: 200, contentType: 'text/plain', body: `g3-visitor-${++nextId}`,
  }));
  await context.routeWebSocket('**/peerjs?**', socket => {
    const url = new URL(socket.url());
    const id = url.searchParams.get('id');
    if (!id) { socket.close(); return; }
    if (registered.has(id)) {
      socket.send(JSON.stringify({ type: 'ID-TAKEN' }));
      socket.close();
      return;
    }
    registered.set(id, socket);
    socket.onMessage(data => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.type === 'HEARTBEAT') return;
      traffic.push({ from: id, to: msg.dst, type: msg.type });
      const receiver = registered.get(msg.dst);
      const packet = JSON.stringify({ ...msg, src: id });
      if (receiver) receiver.send(packet);
      else if (msg.type === 'OFFER') {
        const queued = pending.get(msg.dst) || [];
        queued.push(packet);
        pending.set(msg.dst, queued);
      }
    });
    socket.onClose(() => { if (registered.get(id) === socket) registered.delete(id); });
    socket.send(JSON.stringify({ type: 'OPEN' }));
    for (const packet of pending.get(id) || []) socket.send(packet);
    pending.delete(id);
  });
  return { traffic, registered };
}

// Capture only the real network object constructed by the production plugin.
// In particular, sendRaw below goes through PeerJS DataConnection.send and its
// native SCTP channel. The signaling mock never handles application data.
async function captureRealLobbyNetworks(context) {
  await context.addInitScript(() => {
    window.__RPJS_TEST_NETWORK_HOOK__ = network => {
      window.__rpjsActualNetwork = network;
    };
  });
}

async function sendActualPeerJsData(page, message) {
  return page.evaluate(message => {
    const network = window.__rpjsActualNetwork;
    const connection = network?.connections.get(network.lobbyId);
    if (!connection?.open) throw new Error('actual PeerJS hub DataConnection is not open');
    connection.send(message);
    return { peerId: connection.peer, open: connection.open };
  }, message);
}

test('actual PeerJS DataConnection rejects forged visitor hub controls and attributes chat to connection', async ({ browser }) => {
  const context = await browser.newContext();
  await captureRealLobbyNetworks(context);
  const signal = await installPeerJsSignaling(context);
  const room = `g4-forgery-${Date.now()}`;
  const errors = [];
  async function join() {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`/example/?room=${room}`);
    await page.locator('#rpjs-btn-lobby').click();
    await expect(page.locator('.rpjs-lobby-panel')).toBeVisible();
    return page;
  }
  try {
    const hub = await join();
    const attacker = await join();
    const victim = await join();
    await expect.poll(() => hub.locator('.rpjs-user-item').count(), { timeout: 20000 }).toBe(3);
    await expect.poll(() => attacker.evaluate(() => window.__rpjsActualNetwork?.connections.get(window.__rpjsActualNetwork.lobbyId)?.open)).toBe(true);
    const victimBefore = await victim.evaluate(() => {
      const network = window.__rpjsActualNetwork;
      return { followMode: network.followMode, activePollId: network._activePollId, messages: network.chatMessages.length };
    });
    for (const type of ['poll-start', 'poll-results', 'follow-mode', 'jump-slide', 'user-list']) {
      const receipt = await sendActualPeerJsData(attacker, {
        type, timestamp: Date.now(), payload: {
          pollId: 'forged-poll', active: true, indexh: 99,
          users: [{ id: 'forged-hub', username: '<img src=x onerror=alert(1)>' }],
          epoch: 999, sessionId: 'forged-session', revision: 999,
        },
      });
      expect(receipt.open).toBe(true);
    }
    await expect.poll(() => victim.evaluate(() => {
      const network = window.__rpjsActualNetwork;
      return { followMode: network.followMode, activePollId: network._activePollId, messages: network.chatMessages.length };
    })).toEqual(victimBefore);
    await expect(victim.locator('.rpjs-user-item').filter({ hasText: 'forged-hub' })).toHaveCount(0);
    await expect(victim.locator('#rpjs-chat-messages img')).toHaveCount(0);

    const attackerId = await attacker.evaluate(() => window.__rpjsActualNetwork.myId);
    await sendActualPeerJsData(attacker, {
      type: 'chat', timestamp: Date.now(),
      payload: { from: 'forged-hub', username: '<img src=x onerror=alert(1)>', text: 'G4 real SCTP attribution <img src=x onerror=alert(1)>' },
    });
    await expect(victim.locator('#rpjs-chat-messages')).toContainText('G4 real SCTP attribution');
    await expect(victim.locator('#rpjs-chat-messages img')).toHaveCount(0);
    expect(await victim.evaluate(() => window.__rpjsActualNetwork.chatMessages.at(-1).from)).toBe(attackerId);
    // Inject from the genuine hub's PeerJS DataConnection, then replay the
    // same revision, an older revision and a wrong hub identity. Only the
    // first authoritative poll-start may reach the visitor's event handler.
    await victim.evaluate(() => {
      window.__g4PollStarts = [];
      window.__rpjsActualNetwork.on('poll-start', payload => window.__g4PollStarts.push(payload.pollId));
    });
    const victimId = await victim.evaluate(() => window.__rpjsActualNetwork.myId);
    const sync = await hub.evaluate(() => {
      const network = window.__rpjsActualNetwork;
      return { hubId: network.myId, epoch: network._hubEpoch, seq: 10000 };
    });
    for (const hubSync of [sync, sync, { ...sync, seq: 9999 }, { ...sync, hubId: 'forged-hub', seq: 10001 }]) {
      await hub.evaluate(({ victimId, hubSync }) => {
        const network = window.__rpjsActualNetwork;
        const connection = network.connections.get(victimId);
        if (!connection?.open) throw new Error('real hub PeerJS DataConnection closed');
        connection.send({ type: 'poll-start', timestamp: Date.now(), payload: { pollId: 'g4-valid-poll', question: 'verified', hubSync } });
      }, { victimId, hubSync });
    }
    await expect.poll(() => victim.evaluate(() => window.__g4PollStarts)).toEqual(['g4-valid-poll']);
    expect(signal.traffic.some(item => item.type === 'OFFER')).toBe(true);
    expect(signal.traffic.some(item => item.type === 'ANSWER')).toBe(true);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('actual PeerJS DataConnection close, offline rejection and fresh LobbyNetwork.connect reconcile membership and chat', async ({ browser }) => {
  const context = await browser.newContext();
  await captureRealLobbyNetworks(context);
  const signal = await installPeerJsSignaling(context);
  const room = `g5-reconnect-${Date.now()}`;
  async function join() {
    const page = await context.newPage();
    await page.goto(`/example/?room=${room}`);
    await page.locator('#rpjs-btn-lobby').click();
    return page;
  }
  try {
    const hub = await join();
    const visitor = await join();
    await expect.poll(() => hub.locator('.rpjs-user-item').count(), { timeout: 20000 }).toBe(2);
    const oldId = await visitor.evaluate(() => window.__rpjsActualNetwork.myId);
    await visitor.locator('#rpjs-chat-input').fill('G5 before disconnect');
    await visitor.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect(hub.locator('#rpjs-chat-messages')).toContainText('G5 before disconnect');
    await visitor.evaluate(() => window.__rpjsActualNetwork.connections.get(window.__rpjsActualNetwork.lobbyId).close());
    await expect.poll(() => hub.evaluate(id => window.__rpjsActualNetwork.users.has(id), oldId)).toBe(false);
    await expect.poll(() => visitor.evaluate(() => window.__rpjsActualNetwork.connections.get(window.__rpjsActualNetwork.lobbyId)?.open)).toBe(false);
    await visitor.locator('#rpjs-chat-input').fill('G5 offline must remain');
    await visitor.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect(visitor.locator('#rpjs-chat-input')).toHaveValue('G5 offline must remain');
    await expect(visitor.locator('.rpjs-chat-system')).toContainText('not sent');
    await expect(hub.locator('#rpjs-chat-messages')).not.toContainText('G5 offline must remain');

    // Reload creates a fresh production LobbyNetwork, invokes connect(settings)
    // and negotiates a fresh PeerJS DataConnection over native SCTP.
    await visitor.reload();
    await visitor.locator('#rpjs-btn-lobby').click();
    await expect.poll(() => hub.locator('.rpjs-user-item').count(), { timeout: 20000 }).toBe(2);
    const newId = await visitor.evaluate(() => window.__rpjsActualNetwork.myId);
    expect(newId).not.toBe(oldId);
    expect(await hub.evaluate(id => window.__rpjsActualNetwork.users.has(id), oldId)).toBe(false);
    await visitor.locator('#rpjs-chat-input').fill('G5 restored connection');
    await visitor.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect.poll(() => hub.evaluate(() => window.__rpjsActualNetwork.chatMessages.filter(m => m.text === 'G5 restored connection').length)).toBe(1);
    await expect(visitor.locator('#rpjs-chat-messages')).toContainText('G5 before disconnect');
    expect(signal.traffic.filter(item => item.type === 'OFFER').length).toBeGreaterThanOrEqual(2);
    expect(signal.traffic.filter(item => item.type === 'ANSWER').length).toBeGreaterThanOrEqual(2);
  } finally { await context.close(); }
});

test('actual PeerJS hub DataConnection rejects retired epochs, stale poll revisions and wrong sessions', async ({ browser }) => {
  const context = await browser.newContext();
  await captureRealLobbyNetworks(context);
  const signal = await installPeerJsSignaling(context);
  const room = `g5-epochs-${Date.now()}`;
  try {
    const hub = await context.newPage();
    await hub.goto(`/example/?room=${room}`);
    await hub.locator('#rpjs-btn-lobby').click();
    const visitor = await context.newPage();
    await visitor.goto(`/example/?room=${room}`);
    await visitor.locator('#rpjs-btn-lobby').click();
    await expect.poll(() => hub.locator('.rpjs-user-item').count(), { timeout: 20000 }).toBe(2);
    await visitor.evaluate(() => {
      window.__g5Accepted = [];
      for (const type of ['poll-start', 'poll-results']) {
        window.__rpjsActualNetwork.on(type, payload => window.__g5Accepted.push(`${type}:${payload.pollId}`));
      }
    });
    const visitorId = await visitor.evaluate(() => window.__rpjsActualNetwork.myId);
    const hubId = await hub.evaluate(() => window.__rpjsActualNetwork.myId);
    for (const { type, pollId, epoch, seq, claimedHub } of [
      { type: 'poll-start', pollId: 'old', epoch: 'session-a', seq: 10 },
      { type: 'poll-start', pollId: 'duplicate', epoch: 'session-a', seq: 10 },
      { type: 'poll-start', pollId: 'stale', epoch: 'session-a', seq: 9 },
      { type: 'poll-results', pollId: 'wrong-session', epoch: 'session-a', seq: 11, claimedHub: 'other-hub' },
      { type: 'poll-start', pollId: 'current', epoch: 'session-b', seq: 1 },
      { type: 'poll-start', pollId: 'retired', epoch: 'session-a', seq: 12 },
      { type: 'poll-results', pollId: 'wrong-poll', epoch: 'session-b', seq: 2 },
      { type: 'poll-results', pollId: 'current', epoch: 'session-b', seq: 3 },
    ]) {
      await hub.evaluate(({ visitorId, type, pollId, epoch, seq, claimedHub, hubId }) => {
        const connection = window.__rpjsActualNetwork.connections.get(visitorId);
        if (!connection?.open) throw new Error('hub SCTP channel unavailable');
        connection.send({ type, timestamp: Date.now(), payload: { pollId, question: 'G5', hubSync: { hubId: claimedHub || hubId, epoch, seq } } });
      }, { visitorId, type, pollId, epoch, seq, claimedHub, hubId });
    }
    await expect.poll(() => visitor.evaluate(() => window.__g5Accepted)).toEqual([
      'poll-start:old', 'poll-start:current', 'poll-results:current',
    ]);
    expect(signal.traffic.some(item => item.type === 'OFFER')).toBe(true);
    expect(signal.traffic.some(item => item.type === 'ANSWER')).toBe(true);
  } finally { await context.close(); }
});

test('actual PeerJS signaling and LobbyNetwork.connect negotiate native two-tab WebRTC chat', async ({ browser }) => {
  const context = await browser.newContext();
  const signal = await installPeerJsSignaling(context);
  const room = `g3-real-peerjs-${Date.now()}`;
  const errors = [];
  try {
    const hub = await context.newPage();
    hub.on('pageerror', error => errors.push(error.message));
    await hub.goto(`/example/?room=${room}`);
    await expect(hub.locator('#rpjs-btn-hub')).toBeVisible({ timeout: 15000 });
    const visitor = await context.newPage();
    visitor.on('pageerror', error => errors.push(error.message));
    await visitor.goto(`/example/?room=${room}`);
    await expect(visitor.locator('#rpjs-btn-hub')).toHaveCount(0, { timeout: 20000 });
    await hub.locator('#rpjs-btn-lobby').click();
    await visitor.locator('#rpjs-btn-lobby').click();
    await expect.poll(() => hub.locator('.rpjs-user-item').count(), { timeout: 20000 }).toBe(2);
    await visitor.locator('#rpjs-chat-input').fill('G3 PeerJS <img src=x onerror=alert(1)>');
    await visitor.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect(hub.locator('#rpjs-chat-messages')).toContainText('G3 PeerJS <img', { timeout: 15000 });
    await expect(hub.locator('#rpjs-chat-messages img')).toHaveCount(0);
    expect(signal.traffic.some(item => item.type === 'OFFER')).toBe(true);
    expect(signal.traffic.some(item => item.type === 'ANSWER')).toBe(true);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('actual PeerJS signaling isolates rooms, private chat, and late-join public history', async ({ browser }) => {
  const context = await browser.newContext();
  const signal = await installPeerJsSignaling(context);
  const room = `g3-scoped-${Date.now()}`;
  async function join(name, suffix = '') {
    const page = await context.newPage();
    await page.goto(`/example/?room=${room}${suffix}`);
    await page.locator('#rpjs-btn-lobby').click();
    await expect(page.locator('.rpjs-lobby-panel')).toBeVisible();
    return page;
  }
  try {
    const hub = await join('hub');
    await expect(hub.locator('#rpjs-btn-hub')).toBeVisible();
    const alice = await join('alice');
    const bob = await join('bob');
    await expect.poll(() => hub.locator('.rpjs-user-item').count()).toBe(3);
    await alice.locator('#rpjs-chat-input').fill('G3 public history');
    await alice.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect(bob.locator('#rpjs-chat-messages')).toContainText('G3 public history');

    expect(signal.registered.size).toBe(3);
    // The user list is authoritative UI state, not an injected recipient.
    await alice.locator('.rpjs-user-item').filter({ hasText: /Visitor/ }).last().click();
    await alice.locator('#rpjs-chat-input').fill('G3 private only');
    await alice.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect(bob.locator('#rpjs-chat-messages')).toContainText('G3 private only');
    await expect(hub.locator('#rpjs-chat-messages')).not.toContainText('G3 private only');

    const outsider = await join('outsider', '-different');
    await expect(outsider.locator('#rpjs-btn-hub')).toBeVisible();
    await expect(outsider.locator('#rpjs-chat-messages')).not.toContainText('G3 public history');
    const late = await join('late');
    await expect(late.locator('#rpjs-chat-messages')).toContainText('G3 public history');
    await expect(late.locator('#rpjs-chat-messages')).not.toContainText('G3 private only');
  } finally { await context.close(); }
});

test('public PeerJS signaling is a separate opt-in external integration check', async ({ browser }) => {
  test.skip(process.env.RPJS_LIVE_PEERJS !== '1', 'External signaling requires RPJS_LIVE_PEERJS=1.');
  const context = await browser.newContext();
  const room = `g3-external-${Date.now()}`;
  try {
    const hub = await context.newPage();
    await hub.goto(`/example/?room=${room}`);
    await expect(hub.locator('#rpjs-btn-hub')).toBeVisible({ timeout: 30000 });
    const visitor = await context.newPage();
    await visitor.goto(`/example/?room=${room}`);
    await expect(visitor.locator('#rpjs-btn-hub')).toHaveCount(0, { timeout: 30000 });
    await hub.locator('#rpjs-btn-lobby').click();
    await visitor.locator('#rpjs-btn-lobby').click();
    await expect.poll(() => hub.locator('.rpjs-user-item').count(), { timeout: 30000 }).toBe(2);
    await visitor.locator('#rpjs-chat-input').fill('G3 external real PeerServer');
    await visitor.locator('#rpjs-chat-form').evaluate(form => form.requestSubmit());
    await expect(hub.locator('#rpjs-chat-messages')).toContainText('G3 external real PeerServer');
  } finally { await context.close(); }
});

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
