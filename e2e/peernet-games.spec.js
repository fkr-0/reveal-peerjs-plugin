import { test, expect } from '@playwright/test';
import { ArenaGame } from '../src/arena-game.js';
import { PongGame } from '../src/pong.js';

const LIVE_PEERNET = process.env.RPJS_LIVE_PEERJS === '1';

test('live PeernetJS hub/visitor Arena lifecycle converges and terminates', async ({ browser }) => {
  test.skip(!LIVE_PEERNET, 'Set RPJS_LIVE_PEERJS=1 for live signaling and data-channel acceptance.');
  const hubContext = await browser.newContext();
  const visitorContext = await browser.newContext();
  try {
    const hub = await hubContext.newPage();
    const visitor = await visitorContext.newPage();
    const room = `/example/?multiplayer=arena-g2-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await hub.goto(room);
    await expect(hub.locator('#rpjs-btn-hub')).toBeVisible({ timeout: 30000 });
    await visitor.goto(room);
    await expect(visitor.locator('#rpjs-btn-hub')).toHaveCount(0);

    await hub.locator('#rpjs-btn-lobby').click();
    await visitor.locator('#rpjs-btn-lobby').click();
    await expect.poll(() => visitor.locator('.rpjs-user-item').count(), { timeout: 30000 }).toBe(2);
    await hub.locator('#rpjs-btn-hub').click();
    await hub.locator('#rpjs-hub-arena').click();
    await expect(hub.locator('.rpjs-arena-overlay')).toBeVisible();
    await expect(visitor.locator('.rpjs-arena-overlay')).toBeVisible({ timeout: 15000 });
    // Both real browser peers must render the hub's two-player roster.
    await expect(hub.locator('.rpjs-arena-scoreboard-row')).toHaveCount(2);
    await expect(visitor.locator('.rpjs-arena-scoreboard-row')).toHaveCount(2, { timeout: 15000 });
    await expect(visitor.locator('#rpjs-arena-player-count')).toContainText('2');

    await hub.locator('#rpjs-arena-exit').click();
    await expect(visitor.locator('.rpjs-arena-overlay')).toHaveAttribute('data-game-ended', 'true', { timeout: 15000 });
    await visitor.locator('.rpjs-arena-overlay').click();
    await expect(visitor.locator('.rpjs-arena-overlay')).toHaveCount(0);
    await expect(hub.locator('.rpjs-arena-overlay')).toHaveCount(0);
  } finally {
    await hubContext.close();
    await visitorContext.close();
  }
});

function arena(isHub) {
  const game = Object.create(ArenaGame.prototype);
  Object.assign(game, {
    isHub, running: true, gameId: 'round-new',
    network: { myId: 'hub' }, players: new Map(), bullets: [],
    items: [], zombies: [], _events: [], _hitFlashes: [],
    _revision: 0, _lastAppliedRevision: -1,
    _lastInputSequence: new Map(), _lastShootSequence: new Map(),
    W: 800, H: 600, walls: [], _resolveWalls() {},
  });
  return game;
}

test('Arena follower fences reordered, duplicate and previous-game snapshots', () => {
  const follower = arena(false);
  const snapshot = (revision, gameId = 'round-new') => ({
    gameId, revision, players: { hub: { x: revision, y: 100, hp: 100 } },
  });
  follower._handleStateUpdate(snapshot(4));
  expect(follower.players.get('hub').x).toBe(4);
  follower._handleStateUpdate(snapshot(3));
  follower._handleStateUpdate(snapshot(4));
  follower._handleStateUpdate(snapshot(100, 'round-old'));
  follower._handleStateUpdate({ ...snapshot(5), revision: NaN });
  expect(follower.players.get('hub').x).toBe(4);
  follower._handleStateUpdate(snapshot(6));
  expect(follower.players.get('hub').x).toBe(6);
});

test('Arena hub removes a departed participant but rejects stale and self-leave events', () => {
  const hub = arena(true);
  hub.players.set('hub', { x: 20 });
  hub.players.set('peer', { x: 40 });
  hub.bullets = [{ from: 'peer' }, { from: 'hub' }];
  hub._recordEvent = () => {};
  hub._checkGameOver = () => {};
  hub._handlePeerLeave({ gameId: 'round-old', peerId: 'peer' });
  hub._handlePeerLeave({ gameId: 'round-new', peerId: 'hub' });
  hub._handlePeerLeave({ gameId: 'round-new' });
  expect([...hub.players.keys()]).toEqual(['hub', 'peer']);
  hub._handlePeerLeave({ gameId: 'round-new', peerId: 'peer' });
  expect([...hub.players.keys()]).toEqual(['hub']);
  expect(hub.bullets).toEqual([{ from: 'hub' }]);
  hub.running = false;
  hub.players.set('peer', { x: 40 });
  hub._handlePeerLeave({ gameId: 'round-new', peerId: 'peer' });
  expect(hub.players.has('peer')).toBe(true);
});

test('Arena rejects legacy unsequenced commands and unversioned snapshots', () => {
  const hub = arena(true);
  const player = { x: 100, y: 100, angle: 0, hp: 100, eliminated: false };
  hub.players.set('peer', player);
  hub._handleRemoteInput({ gameId: 'round-new', from: 'peer', x: 200, y: 100 });
  hub._handleRemoteInput({ gameId: 'round-old', from: 'peer', seq: 1, x: 200, y: 100 });
  expect(player.x).toBe(100);
  const follower = arena(false);
  follower._handleStateUpdate({ gameId: 'round-new', players: { hub: { x: 50 } } });
  expect(follower.players.size).toBe(0);
});

test('Arena hub fences duplicate and wrong-game movement; ignores forged damage fields', () => {
  const hub = arena(true);
  const player = { x: 100, y: 100, radius: 10, angle: 0, hp: 100, armor: 0, eliminated: false };
  hub.players.set('peer', player);
  hub._moveSpeedFor = () => 10;
  const input = { gameId: 'round-new', from: 'peer', seq: 1, x: 200, y: 100, hp: 0, eliminated: true };
  hub._handleRemoteInput(input);
  expect(player.x).toBeGreaterThan(100);
  const acceptedX = player.x;
  hub._handleRemoteInput({ ...input, x: 500 });
  hub._handleRemoteInput({ ...input, seq: 9, gameId: 'round-old', x: 500 });
  hub._handleRemoteInput({ ...input, seq: 0, x: 500 });
  expect(player.x).toBe(acceptedX);
  expect(player.hp).toBe(100);
  expect(player.eliminated).toBe(false);
  hub._handleRemoteInput({ ...input, seq: 2, x: 200 });
  expect(player.x).toBeGreaterThan(acceptedX);
});

test('Arena late join converges from an authoritative full snapshot and removes ghosts', () => {
  const follower = arena(false);
  follower.players.set('ghost', { x: 1 });
  follower._handleStateUpdate({ gameId: 'round-new', revision: 1, players: {
    hub: { x: 20, y: 30, hp: 100 }, peer: { x: 40, y: 50, hp: 100 },
  } });
  expect([...follower.players.keys()].sort()).toEqual(['hub', 'peer']);
  follower._handleStateUpdate({ gameId: 'round-new', revision: 2, players: {
    hub: { x: 24, y: 30, hp: 100 },
  } });
  expect([...follower.players.keys()]).toEqual(['hub']);
});

test('Pong follower rejects malformed, repeated and reordered frames', () => {
  const pong = Object.create(PongGame.prototype);
  Object.assign(pong, { _lastAppliedFrame: -1, scoreLeft: 0, scoreRight: 0, _updateScore() {} });
  const snapshot = frame => ({ frame, ball: { x: frame, y: 1, vx: 1, vy: 1 },
    leftY: 100, rightY: 100, scoreLeft: 2, scoreRight: 1, currentSpeed: 4, hitCount: 2 });
  pong._applyState(snapshot(5));
  pong._applyState(snapshot(4));
  pong._applyState({ ...snapshot(6), scoreLeft: Infinity });
  pong._applyState({ ...snapshot(6), ball: { x: NaN, y: 1, vx: 1, vy: 1 } });
  expect(pong.ball.x).toBe(5);
  expect(pong._lastAppliedFrame).toBe(5);
  pong._applyState(snapshot(7));
  expect(pong.ball.x).toBe(7);
});
