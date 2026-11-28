// Source snapshot: @peernet/peernetjs 0.1.0-dev.0, commit
// 016a6aa0dbcdfa37cc3a6450feb2b0e25f1e36d1 (vendored under peernet-vendor).
// Local hardening delta: PeernetLobby reconnect capped at eight attempts.
import Peer from 'peerjs';
import { PeernetClient, PeerJsHubTransport } from './peernet-vendor/src/index.js';
import { PROTOCOL_VERSION } from './protocol.js';

export const APP_TOPIC = 'reveal/application-v2';
export const MAX_PEERS = 32;
export const MAX_PACKET_BYTES = 65536;

export function validateAppPacket(packet, room) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return false;
  if (packet.protocolVersion !== PROTOCOL_VERSION || packet.room !== room) return false;
  if (typeof packet.type !== 'string' || packet.type.length > 64) return false;
  if (!packet.payload || typeof packet.payload !== 'object' || Array.isArray(packet.payload)) return false;
  try { return JSON.stringify(packet).length <= MAX_PACKET_BYTES; } catch { return false; }
}

export function createPeernetRuntime(room, username, options = {}) {
  const transport = new PeerJsHubTransport({
    lobbyId: room,
    username,
    Peer: options.Peer || Peer,
    ...(options.LobbyClass ? { LobbyClass: options.LobbyClass } : {}),
  });
  return { transport, client: new PeernetClient({ transport }) };
}
