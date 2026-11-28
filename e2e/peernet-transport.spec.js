import { expect, test } from '@playwright/test';
import { PeernetClient, PeerJsHubTransport } from '../src/peernet-vendor/src/index.js';
import { APP_TOPIC, validateAppPacket } from '../src/peernet-transport.js';
import { MSG, createMessage } from '../src/protocol.js';
import { LobbyNetwork } from '../src/networking.js';

class MemoryLobby extends EventTarget {
  static rooms = new Map();
  static next = 0;
  constructor(room) {
    super();
    this.room = room;
    this.myId = null;
    this.peers = new Map();
    this.health = { connected: false, state: 'idle', role: 'offline' };
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  async connect() {
    const members = MemoryLobby.rooms.get(this.room) || new Map();
    this.myId = members.size === 0 ? this.room : `visitor-${++MemoryLobby.next}`;
    for (const [id, other] of members) {
      this.peers.set(id, { conn: { open: true } });
      other.peers.set(this.myId, { conn: { open: true } });
      other.emit('peers', other.peers);
    }
    members.set(this.myId, this);
    MemoryLobby.rooms.set(this.room, members);
    this.health = { connected: true, state: 'connected', role: this.myId === this.room ? 'hub' : 'client' };
    this.emit('health', this.health);
    this.emit('peers', this.peers);
    return this.myId;
  }
  send(id, envelope) {
    const other = MemoryLobby.rooms.get(this.room)?.get(id);
    if (!this.peers.has(id) || !other) return false;
    other.emit('data', { from: this.myId, data: envelope });
    return true;
  }
  broadcast(envelope) {
    return [...this.peers.keys()].filter(id => this.send(id, envelope)).length;
  }
  async reconnect() { this.destroy(); return this.connect(); }
  destroy() {
    const members = MemoryLobby.rooms.get(this.room);
    members?.delete(this.myId);
    for (const other of members?.values() || []) {
      other.peers.delete(this.myId);
      other.emit('peers', other.peers);
    }
    this.peers.clear();
    this.health = { connected: false, state: 'stopped', role: 'offline' };
    this.emit('health', this.health);
  }
}

function client(room) {
  return new PeernetClient({ transport: new PeerJsHubTransport({ lobbyId: room, LobbyClass: MemoryLobby }) });
}

test.beforeEach(() => { MemoryLobby.rooms.clear(); MemoryLobby.next = 0; });

test('PeernetJS transports v1 envelopes to two peers with metadata identity', async () => {
  const hub = client('room-a');
  const first = client('room-a');
  const second = client('room-a');
  const received = [];
  hub.on(`message:${APP_TOPIC}`, item => received.push(item));
  expect(await hub.start()).toBe(true);
  expect(await first.start()).toBe(true);
  expect(await second.start()).toBe(true);
  expect(first.send('room-a', APP_TOPIC, { ...createMessage(MSG.CHAT, { text: 'hello' }), room: 'room-a' })).toBe(true);
  expect(second.send('room-a', APP_TOPIC, { ...createMessage(MSG.CHAT, { text: 'again' }), room: 'room-a' })).toBe(true);
  expect(received.map(item => item.from)).toEqual(['visitor-1', 'visitor-2']);
  expect(received.every(item => item.envelope.protocol === 'peernet/message' && item.envelope.version === 1)).toBe(true);
  await Promise.all([hub.destroy(), first.destroy(), second.destroy()]);
});

test('real LobbyNetwork hub relays chat to two visitors and rejects direct spoofing', async () => {
  globalThis.window = { location: { href: 'http://deck.test/peernet' } };
  const networks = [0, 1, 2].map(() => new LobbyNetwork({ peernetOptions: { LobbyClass: MemoryLobby } }));
  const seen = [[], [], []];
  networks.forEach((network, i) => network.on('chat', message => seen[i].push(message.text)));
  try {
    expect(await networks[0].connect({ username: 'Host' })).toEqual({ isHub: true });
    expect(await networks[1].connect({ username: 'Alice' })).toEqual({ isHub: false });
    expect(await networks[2].connect({ username: 'Bob' })).toEqual({ isHub: false });
    expect(networks[0].getUserList()).toHaveLength(3);
    networks[1].sendChat('secure hello');
    expect(seen).toEqual([['secure hello'], ['secure hello'], ['secure hello']]);

    const attacker = networks[2];
    const recipient = networks[1];
    const forged = { ...createMessage(MSG.ARENA_STATE, {
      gameId: 'fake', hubSync: { hubId: recipient.lobbyId, epoch: 'fake', seq: 99 },
    }), room: recipient.lobbyId };
    let accepted = 0;
    recipient.on('arena-state', () => accepted++);
    attacker._peernet.client.send(recipient.myId, APP_TOPIC, forged);
    expect(accepted).toBe(0);
    attacker._peernet.client.send(recipient.myId, APP_TOPIC, { ...forged, room: 'other-room' });
    expect(accepted).toBe(0);
  } finally {
    networks.forEach(network => network.destroy());
  }
});

test('wrong room, version and oversized payload fail closed', () => {
  const valid = { ...createMessage(MSG.CHAT, { text: 'fine' }), room: 'room-a' };
  expect(validateAppPacket(valid, 'room-a')).toBe(true);
  expect(validateAppPacket(valid, 'room-b')).toBe(false);
  expect(validateAppPacket({ ...valid, protocolVersion: 1 }, 'room-a')).toBe(false);
  expect(validateAppPacket({ ...valid, payload: { text: 'x'.repeat(70000) } }, 'room-a')).toBe(false);
});

test('stopped client refuses send, restart restores delivery', async () => {
  const hub = client('room-b');
  const visitor = client('room-b');
  let received = 0;
  hub.on(`message:${APP_TOPIC}`, () => received++);
  await hub.start();
  await visitor.start();
  await visitor.stop();
  expect(visitor.send('room-b', APP_TOPIC, { room: 'room-b' })).toBe(false);
  expect(await visitor.reconnect()).toBe(true);
  expect(visitor.send('room-b', APP_TOPIC, { ...createMessage(MSG.CHAT, {}), room: 'room-b' })).toBe(true);
  expect(received).toBe(1);
  await visitor.destroy();
  await hub.destroy();
});
