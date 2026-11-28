import { test, expect } from '@playwright/test';

async function harness(page) {
  await page.goto('/e2e/fixtures/peernet-adversarial-harness.html');
  await page.waitForFunction(() => Boolean(window.__peernetAdversarial));
}

test.describe('Deterministic hub adversarial contract (stub transport, not signaling)', () => {
  test.beforeEach(async ({ page }) => harness(page));

  test('four peers: hub derives public-chat sender from connection, never payload', async ({ page }) => {
    const result = await page.evaluate(() => {
      const { LobbyNetwork, MSG } = window.__peernetAdversarial;
      const hub = new LobbyNetwork();
      hub.isHub = true;
      hub.myId = 'hub';
      hub.myUser = { id: 'hub', username: 'Host', color: '#fff', isHub: true, number: 0 };
      hub.users.set('hub', hub.myUser);
      const deliveries = Object.fromEntries(['a', 'b', 'c'].map(id => [id, []]));
      for (const id of Object.keys(deliveries)) {
        const conn = { peer: id, open: true, send: msg => deliveries[id].push(msg) };
        hub.connections.set(id, conn);
        hub._handleHubMessage({ type: MSG.JOIN, payload: { username: id } }, conn);
      }
      for (const id of Object.keys(deliveries)) deliveries[id].length = 0;
      hub._handleHubMessage({ type: MSG.CHAT, timestamp: 7,
        payload: { from: 'hub', isHub: true, username: 'Host', text: 'attacker message' } },
      hub.connections.get('a'));
      return { members: hub.users.size, delivered: Object.fromEntries(
        Object.entries(deliveries).map(([id, msgs]) => [id, msgs.filter(m => m.type === MSG.CHAT).map(m => m.payload.from)])),
        history: hub.chatMessages.map(m => ({ from: m.from, username: m.username })) };
    });
    expect(result.members).toBe(4);
    expect(result.history).toEqual([{ from: 'a', username: 'a' }]);
    expect(result.delivered).toEqual({ a: ['a'], b: ['a'], c: ['a'] });
  });

  test('private chat is routed only to recipient and not inserted into public history', async ({ page }) => {
    const result = await page.evaluate(() => {
      const { LobbyNetwork, MSG } = window.__peernetAdversarial;
      const hub = new LobbyNetwork();
      hub.isHub = true;
      hub.myId = 'hub';
      const deliveries = { a: [], b: [], c: [] };
      for (const id of Object.keys(deliveries)) {
        const conn = { peer: id, open: true, send: m => deliveries[id].push(m) };
        hub.connections.set(id, conn);
        hub.users.set(id, { id, username: id, color: '#abc', conn });
      }
      hub._handleHubMessage({ type: MSG.PRIVATE_CHAT, timestamp: 1,
        payload: { from: 'c', to: 'b', text: 'secret' } }, hub.connections.get('a'));
      return { deliveries: Object.fromEntries(Object.entries(deliveries).map(([id, msgs]) =>
        [id, msgs.map(m => ({ type: m.type, from: m.payload.from }))])), history: hub.chatMessages };
    });
    expect(result.deliveries).toEqual({ a: [], b: [{ type: 'private-chat', from: 'a' }], c: [] });
    expect(result.history).toEqual([]);
  });

  test('cross-lobby direct packets are ignored by visitors', async ({ page }) => {
    const result = await page.evaluate(() => {
      const { LobbyNetwork, MSG } = window.__peernetAdversarial;
      const visitor = new LobbyNetwork();
      visitor.isHub = false;
      visitor.lobbyId = 'hub-room-one';
      visitor.myId = 'a';
      visitor.myUser = { id: 'a', username: 'a' };
      const seen = [];
      visitor.on('chat', m => seen.push(m));
      visitor._handleIncomingMessage({ type: MSG.CHAT, payload: { text: 'foreign' } },
        { peer: 'other-room' }, 'other-room');
      return { seen, history: visitor.chatMessages };
    });
    expect(result).toEqual({ seen: [], history: [] });
  });

  test('oversized public chat is bounded at the hub and malformed input does not crash', async ({ page }) => {
    const result = await page.evaluate(() => {
      const { LobbyNetwork, MSG } = window.__peernetAdversarial;
      const hub = new LobbyNetwork();
      hub.isHub = true;
      hub.users.set('a', { id: 'a', username: 'a', color: '#abc' });
      const conn = { peer: 'a' };
      for (const data of [null, {}, { type: MSG.CHAT, payload: null },
        { type: MSG.CHAT, payload: { text: 'x'.repeat(100_000) } }]) hub._handleHubMessage(data, conn);
      return hub.chatMessages.map(msg => msg.text.length);
    });
    expect(result).toEqual([0, 4000]);
  });

  test('DoS: public-chat history is capped at 50 messages', async ({ page }) => {
    const length = await page.evaluate(() => {
      const { LobbyNetwork, MSG } = window.__peernetAdversarial;
      const hub = new LobbyNetwork();
      hub.isHub = true;
      hub.users.set('a', { id: 'a', username: 'a', color: '#abc' });
      for (let i = 0; i < 120; i++) hub._handleHubMessage({ type: MSG.CHAT, payload: { text: 'x' } }, { peer: 'a' });
      return hub.chatMessages.length;
    });
    expect(length).toBeLessThanOrEqual(50);
  });

  test('security: fabricated connection object cannot impersonate registered peer', async ({ page }) => {
    const count = await page.evaluate(() => {
      const { LobbyNetwork, MSG } = window.__peernetAdversarial;
      const hub = new LobbyNetwork();
      hub.isHub = true;
      hub.users.set('a', { id: 'a', username: 'a', color: '#abc' });
      hub.connections.set('a', { peer: 'a', open: true });
      hub._peernet = {}; // Activate runtime-bound connection identity fencing.
      hub._handleHubMessage({ type: MSG.CHAT, payload: { text: 'injected' } }, { peer: 'a', open: true });
      return hub.chatMessages.length;
    });
    expect(count).toBe(0);
  });
});
