/**
 * Networking module - PeernetJS hub-authoritative lobby management
 *
 * Architecture:
 * - Star topology: Hub is the central relay
 * - PeernetJS transport elects the deterministic hub ID from URL hash
 * - Visitors connect to the hub
 * - Hub relays messages between all peers
 * - Application messages cross the PeernetJS v1 envelope boundary
 */

import { HUB_AUTHORITATIVE_TYPES, MSG, createMessage } from './protocol.js';
import { normalizeCharacterType } from './arena-rules.js';
import { APP_TOPIC, MAX_PEERS, createPeernetRuntime, validateAppPacket } from './peernet-transport.js';

function createSessionId(prefix) {
  const uuid = globalThis.crypto?.randomUUID?.();
  const entropy = uuid || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${entropy}`;
}

function normalizeUsername(value, fallback = 'Visitor') {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().slice(0, 64);
  return normalized || fallback;
}

function normalizeColor(value, fallback = '#4fc3f7') {
  return typeof value === 'string' && /^#[0-9a-f]{3,8}$/i.test(value) ? value : fallback;
}

const IDENTITY_COLOR_PALETTE = Object.freeze([
  '#4fc3f7',
  '#ffb74d',
  '#81c784',
  '#ba68c8',
  '#ff8a65',
  '#64b5f6',
  '#f06292',
  '#aed581',
]);

export function chooseAvailableIdentityColor(requestedColor, users) {
  const requested = normalizeColor(requestedColor).toLowerCase();
  const used = new Set(
    Array.from(users?.values?.() || users || [])
      .map(user => normalizeColor(user?.color).toLowerCase()),
  );
  if (!used.has(requested)) return requested;
  return IDENTITY_COLOR_PALETTE.find(color => !used.has(color.toLowerCase())) || requested;
}

function normalizeChatText(value) {
  return typeof value === 'string' ? value.slice(0, 4000) : '';
}

function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

function getLobbyId() {
  const url = window.location.href.split('#')[0]; // ignore fragment
  return `reveal-lobby-${hashString(url)}`;
}

export class LobbyNetwork {
  constructor({ peernetOptions = {} } = {}) {
    this.peer = null;
    this.isHub = false;
    this.lobbyId = getLobbyId();
    this.myId = null;
    this.myUser = null; // { id, username, color, arenaCharacter, isHub }
    this.users = new Map(); // peerId -> { id, username, color, isHub, conn }
    this.connections = new Map(); // peerId -> DataConnection
    this.chatMessages = [];
    this.followMode = false;
    this.listeners = new Map(); // event -> [callbacks]
    this._visitorCounter = 0;
    this._destroyed = false;
    this._hubSyncSeq = 0;
    this._hubEpoch = createSessionId('hub');
    this._lastHubSyncSeqByType = new Map();
    this._acceptedHubEpochById = new Map();
    this._retiredHubEpochs = new Set();
    this._activePollId = null;
    this._activeArenaId = null;
    this._activeArenaConfig = null;
    this._latestArenaState = null;
    this._pongSessions = new Map();
    this._peernet = null;
    this._peernetOptions = peernetOptions;
    this._peernetHealth = null;
    this._recentEnvelopes = new Map();
    this._joining = false;
  }

  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event).push(callback);
  }

  off(event, callback) {
    if (this.listeners.has(event)) {
      const cbs = this.listeners.get(event).filter(cb => cb !== callback);
      this.listeners.set(event, cbs);
    }
  }

  _emit(event, data) {
    if (this.listeners.has(event)) {
      for (const cb of this.listeners.get(event)) {
        try { cb(data); } catch (e) { console.error('[RevealPeerJS] Listener error:', e); }
      }
    }
  }

  sendArenaLeave(gameId) {
    if (this.isHub || !gameId || gameId !== this._activeArenaId) return;
    this._sendToPeer(this.lobbyId, createMessage(MSG.ARENA_LEAVE, { gameId }));
    this._activeArenaId = null;
  }

  // PeernetJS owns discovery, membership transport and health. Application
  // authority remains the fixed lobby hub; mesh peers never become authorities.
  async _connectPeernet(settings = {}) {
    if (this._peernet || this._destroyed) throw new Error('Lobby already started or destroyed');
    const username = normalizeUsername(settings.username || 'Visitor');
    const color = normalizeColor(settings.color);
    const arenaCharacter = normalizeCharacterType(settings.arenaCharacter);
    const runtime = createPeernetRuntime(this.lobbyId, username, this._peernetOptions);
    this._peernet = runtime;
    this._profile = { username, color, arenaCharacter };
    runtime.client.on('message', ({ from, topic, payload, envelope }) => {
      if (topic !== APP_TOPIC || !from || from === this.myId) return;
      if (!validateAppPacket(payload, this.lobbyId)) return;
      const identity = `${from}:${envelope.id}`;
      if (this._recentEnvelopes.has(identity)) return;
      if (this._recentEnvelopes.size >= 512) {
        this._recentEnvelopes.delete(this._recentEnvelopes.keys().next().value);
      }
      this._recentEnvelopes.set(identity, true);
      if (!this.connections.has(from)) return;
      if (this.isHub) {
        if (!this.users.has(from) && payload.type !== MSG.JOIN) return;
        this._handleHubMessage(payload, this.connections.get(from));
      } else if (from === this.lobbyId) {
        this._handleIncomingMessage(payload, { peer: from }, from);
      }
    });
    runtime.client.on('protocol-error', () => this._emit('protocol-error', { reason: 'invalid-peernet-envelope' }));
    runtime.client.on('status', ({ state, health }) => {
      this._peernetHealth = health;
      if (state === 'offline' || state === 'reconnecting') {
        // Invalidate virtual app connections immediately when the underlying
        // SCTP/PeernetJS link is gone, even before a new peers event arrives.
        this._syncPeernetPeers();
        this._emit('disconnected', { peerId: this.lobbyId, reason: state });
      }
      if (state === 'online') {
        if (this.myUser && runtime.transport.myId) {
          const newId = runtime.transport.myId;
          const newHub = runtime.transport.health().role === 'hub' && newId === this.lobbyId;
          if (newId !== this.myId || newHub !== this.isHub) {
            this.myId = newId;
            this.isHub = newHub;
            this.connections.clear();
            this.users.clear();
            this._lastHubSyncSeqByType.clear();
            this._acceptedHubEpochById.clear();
            this._retiredHubEpochs.clear();
            this._activePollId = null;
            this._activeArenaId = null;
            this._activeArenaConfig = null;
            this._latestArenaState = null;
            this._pongSessions.clear();
            this.myUser = { id: newId, ...this._profile, isHub: newHub, number: newHub ? 0 : -1 };
            if (newHub) {
              this._hubEpoch = createSessionId('hub');
              this._hubSyncSeq = 0;
              this.users.set(newId, { ...this.myUser, conn: null });
            }
            this._emit('connected', { isHub: newHub, user: this.myUser, recovered: true });
          }
        }
        this._syncPeernetPeers();
        if (!this.isHub) this._joinPeernetHub();
      }
    });
    const lobby = runtime.transport._ensureLobby();
    lobby.addEventListener('peers', () => this._syncPeernetPeers());
    const ok = await runtime.client.start();
    if (!ok || !runtime.transport.myId) {
      const error = new Error(runtime.client.health().lastError || 'PeernetJS connection unavailable');
      this._emit('error', error);
      await runtime.client.destroy();
      this._peernet = null;
      throw error;
    }
    this.myId = runtime.transport.myId;
    this.isHub = runtime.transport.health().role === 'hub' && this.myId === this.lobbyId;
    if (!this.isHub && !runtime.transport.peers.has(this.lobbyId)) {
      await runtime.client.destroy();
      this._peernet = null;
      throw new Error('Verified hub connection missing');
    }
    this.myUser = { id: this.myId, ...this._profile, isHub: this.isHub, number: this.isHub ? 0 : -1 };
    if (this.isHub) {
      this.myUser.username = username.startsWith('Visitor') ? 'Visitor #1 (Hub)' : username;
      this.users.set(this.myId, { ...this.myUser, conn: null });
    }
    this.connections.clear();
    this._syncPeernetPeers();
    this._emit('connected', { isHub: this.isHub, user: this.myUser });
    if (this.isHub) this._emit('user-list', this.getUserList());
    else this._joinPeernetHub();
    return { isHub: this.isHub };
  }

  _joinPeernetHub() {
    if (!this._peernet || this.isHub || !this.myId || !this.connections.has(this.lobbyId)) return;
    this._sendToPeer(this.lobbyId, createMessage(MSG.JOIN, {
      id: this.myId, ...this._profile, isHub: false,
    }));
  }

  _syncPeernetPeers() {
    if (!this._peernet) return;
    const { transport } = this._peernet;
    const health = transport.health();
    const previous = new Set(this.connections.keys());
    const peers = [...transport.peers.entries()]
      .filter(([id, entry]) => health.connected && id && id !== this.myId && entry?.conn?.open)
      .slice(0, MAX_PEERS);
    for (const [peerId] of peers) {
      previous.delete(peerId);
      if (!this.connections.has(peerId)) {
        this.connections.set(peerId, { peer: peerId, open: true, send: msg => this._sendToPeer(peerId, msg) });
        this._emit('peer-connected', { peerId });
        if (!this.isHub && peerId === this.lobbyId) this._joinPeernetHub();
      }
    }
    for (const peerId of previous) {
      this.connections.delete(peerId);
      const user = this.users.get(peerId);
      if (this.isHub && user) {
        this._endPongSessionsForPeer(peerId);
        if (this._activeArenaId) this._emit('arena-leave', { gameId: this._activeArenaId, peerId });
        this.users.delete(peerId);
        this._broadcastFromHub(createMessage(MSG.LEAVE, { id: peerId, username: user.username }));
        this._emit('user-list', this.getUserList());
      }
      this._emit('peer-disconnected', { peerId, username: user?.username });
    }
  }

  /** Connect through pinned PeernetJS; the legacy PeerJS-only path is removed. */
  connect(settings) {
    return this._connectPeernet(settings);
  }

  /**
   * Hub receives a message from a visitor
   */
  _handleHubMessage(data, fromConn) {
    if (!data || !data.type) return;
    // A transport message may only act through its authenticated live
    // connection. Reject stale or fabricated connection objects, even when
    // they claim the ID of an existing lobby user.
    if (this._peernet && (!fromConn?.open || this.connections.get(fromConn.peer) !== fromConn)) return;

    const msg = data;
    if (!msg.payload || typeof msg.payload !== 'object') msg.payload = {};

    switch (msg.type) {
      case MSG.JOIN: {
        const peerId = fromConn.peer;
        if (!peerId || this.users.has(peerId)) break;
        if (this.users.size >= MAX_PEERS + 1) break;
        this._visitorCounter++;
        // Always assign a unique name if user hasn't set one
        const requestedName = normalizeUsername(msg.payload.username);
        const assignedName = !requestedName.startsWith('Visitor')
          ? requestedName
          : `Visitor #${this._visitorCounter}`;
        const assignedColor = chooseAvailableIdentityColor(msg.payload.color, this.users);

        const user = {
          id: peerId,
          username: assignedName,
          color: assignedColor,
          arenaCharacter: normalizeCharacterType(msg.payload.arenaCharacter),
          isHub: false,
          number: this._visitorCounter,
          conn: fromConn,
        };
        this.users.set(peerId, user);

        // Send the new user their assigned number and current user list
        fromConn.send(createMessage(MSG.USER_LIST, {
          yourNumber: this._visitorCounter,
          yourAssignedName: user.username,
          yourAssignedColor: user.color,
          yourArenaCharacter: user.arenaCharacter,
          users: this.getUserList(),
          chatHistory: this.chatMessages.slice(-50),
        }));

        // Broadcast updated user list to all except the new visitor (who already got theirs)
        this._broadcastFromHub(createMessage(MSG.USER_LIST, {
          users: this.getUserList(),
        }), peerId);

        this._emit('user-list', this.getUserList());
        this._emit('peer-connected', { peerId, username: user.username });
        if (this._activeArenaConfig) {
          fromConn.send(this._createHubMessage(MSG.ARENA_START, this._activeArenaConfig));
          if (this._latestArenaState) fromConn.send(this._createHubMessage(MSG.ARENA_STATE, this._latestArenaState));
        }
        break;
      }

      case MSG.CHAT: {
        const sender = this.users.get(fromConn.peer);
        if (!sender) break;
        const chatMsg = {
          from: fromConn.peer,
          username: sender.username,
          color: sender.color,
          text: normalizeChatText(msg.payload.text),
          timestamp: msg.timestamp,
          private: false,
        };
        this.chatMessages.push(chatMsg);
        if (this.chatMessages.length > 50) this.chatMessages.shift();
        // Relay to all
        this._broadcastFromHub(createMessage(MSG.CHAT, chatMsg));
        this._emit('chat', chatMsg);
        break;
      }

      case MSG.PRIVATE_CHAT: {
        const sender = this.users.get(fromConn.peer);
        if (!sender || !this._isKnownPeer(msg.payload.to)) break;
        const privMsg = {
          from: fromConn.peer,
          to: msg.payload.to,
          username: sender.username,
          color: sender.color,
          text: normalizeChatText(msg.payload.text),
          timestamp: msg.timestamp,
          private: true,
        };
        // Forward to target
        this._sendToPeer(msg.payload.to, createMessage(MSG.PRIVATE_CHAT, privMsg));
        // Also echo back to sender for their UI
        this._emit('chat', privMsg);
        break;
      }

      case MSG.SLIDE_CHANGE: {
        // Visitor reported slide change (for follow mode)
        if (this.followMode && fromConn.peer === this._followTarget) {
          this._broadcastFromHub(createMessage(MSG.JUMP_SLIDE, {
            indexh: msg.payload.indexh,
            indexv: msg.payload.indexv,
          }), fromConn.peer);
        }
        break;
      }

      case MSG.POLL_ANSWER: {
        const sender = this.users.get(fromConn.peer);
        if (!sender || msg.payload.pollId !== this._activePollId) break;
        this._emit('poll-answer', {
          pollId: msg.payload.pollId,
          answer: msg.payload.answer,
          from: fromConn.peer,
          username: sender.username,
        });
        break;
      }

      case MSG.PONG_INVITE: {
        this._handlePongInviteFromPeer(msg.payload, fromConn.peer);
        break;
      }

      case MSG.PONG_MOVE:
      case MSG.PONG_STATE:
      case MSG.PONG_ACCEPT:
      case MSG.PONG_DECLINE:
      case MSG.PONG_SCORE:
      case MSG.PONG_END: {
        this._routePongMessage(msg.type, msg.payload, fromConn.peer);
        break;
      }

      case MSG.ARENA_INPUT:
      case MSG.ARENA_SHOOT: {
        if (!this._activeArenaId || msg.payload.gameId !== this._activeArenaId) break;
        // Inputs are commands for the authoritative hub simulation only.
        // Rebroadcasting commands lets visitors run partial remote simulations
        // and causes divergence from the hub state stream.
        this._emit(msg.type, { ...msg.payload, from: fromConn.peer });
        break;
      }

      case MSG.ARENA_LEAVE: {
        if (!this._activeArenaId || msg.payload.gameId !== this._activeArenaId) break;
        this._emit('arena-leave', {
          gameId: this._activeArenaId,
          peerId: fromConn.peer,
        });
        break;
      }

      case MSG.USERNAME_UPDATE: {
        const u = this.users.get(fromConn.peer);
        if (u) {
          u.username = normalizeUsername(msg.payload.username, u.username);
          u.color = normalizeColor(msg.payload.color, u.color);
          u.arenaCharacter = normalizeCharacterType(msg.payload.arenaCharacter);
          this.users.set(fromConn.peer, u);
          this._broadcastFromHub(createMessage(MSG.USER_LIST, {
            users: this.getUserList(),
          }));
          this._emit('user-list', this.getUserList());
        }
        break;
      }

      default:
        this._emit('raw-message', msg);
    }
  }

  /**
   * Visitor receives a message (from hub or direct peer)
   */
  _handleIncomingMessage(data, conn, fromPeerId) {
    if (!data || !data.type) return;

    const msg = data;
    if (!msg.payload || typeof msg.payload !== 'object') return;

    // The lobby is deliberately hub-centric. Direct PeerJS connections are not
    // trusted as a source of application messages, even if they claim a hub ID.
    if (!this.isHub && fromPeerId !== this.lobbyId) return;

    switch (msg.type) {
      case MSG.USER_LIST: {
        if (msg.payload.yourNumber !== undefined) {
          this.myUser.number = msg.payload.yourNumber;
          this.myUser.arenaCharacter = normalizeCharacterType(
            msg.payload.yourArenaCharacter || this.myUser.arenaCharacter,
          );
          this.myUser.color = normalizeColor(
            msg.payload.yourAssignedColor || this.myUser.color,
            this.myUser.color,
          );
          if (!this.myUser.username || this.myUser.username.startsWith('slide-visitor')) {
            this.myUser.username = msg.payload.yourAssignedName || `slide-visitor#${msg.payload.yourNumber}`;
          }
          this._emit('assigned-name', this.myUser.username);
        }
        if (msg.payload.users) {
          for (const u of msg.payload.users) {
            if (u.id !== this.myId) {
              this.users.set(u.id, { ...u, conn: null });
            }
          }
          // Remove users not in the list anymore
          const ids = new Set(msg.payload.users.map(u => u.id));
          ids.add(this.myId);
          for (const [id] of this.users) {
            if (!ids.has(id)) this.users.delete(id);
          }
        }
        if (msg.payload.chatHistory) {
          this.chatMessages = msg.payload.chatHistory;
          this._emit('chat-history', msg.payload.chatHistory);
        }
        this._emit('user-list', this.getUserList());
        break;
      }

      case MSG.LEAVE: {
        this.users.delete(msg.payload.id);
        this._emit('user-list', this.getUserList());
        this._emit('peer-disconnected', msg.payload);
        break;
      }

      case MSG.CHAT: {
        this.chatMessages.push(msg.payload);
        if (this.chatMessages.length > 50) this.chatMessages.shift();
        this._emit('chat', msg.payload);
        break;
      }

      case MSG.PRIVATE_CHAT: {
        this.chatMessages.push(msg.payload);
        this._emit('chat', msg.payload);
        break;
      }

      case MSG.JUMP_SLIDE: {
        this._emit('jump-slide', msg.payload);
        break;
      }

      case MSG.FOLLOW_MODE: {
        this.followMode = msg.payload.active;
        this._followTarget = msg.payload.target;
        this._emit('follow-mode', msg.payload);
        break;
      }

      case MSG.POLL_START: {
        if (!this._shouldAcceptHubSyncedMessage(msg, fromPeerId, true)) break;
        this._activePollId = msg.payload.pollId;
        this._emit('poll-start', msg.payload);
        break;
      }

      case MSG.POLL_RESULTS: {
        if (!this._shouldAcceptHubSyncedMessage(msg, fromPeerId, true)) break;
        if (this._activePollId && msg.payload.pollId !== this._activePollId) break;
        this._emit('poll-results', msg.payload);
        this._activePollId = null;
        break;
      }

      case MSG.PONG_INVITE:
      case MSG.PONG_MOVE:
      case MSG.PONG_ACCEPT:
      case MSG.PONG_DECLINE:
      case MSG.PONG_STATE:
      case MSG.PONG_SCORE:
      case MSG.PONG_END: {
        if (this._shouldAcceptHubSyncedMessage(msg, fromPeerId, true)) {
          this._emit(msg.type, msg.payload);
        }
        break;
      }

      case MSG.ARENA_START:
      case MSG.ARENA_STATE:
      case MSG.ARENA_HIT:
      case MSG.ARENA_END: {
        if (!this._shouldAcceptHubSyncedMessage(msg, fromPeerId, true)) break;
        if (msg.type === MSG.ARENA_START) {
          this._activeArenaId = msg.payload.gameId;
        } else if (!this._activeArenaId || msg.payload.gameId !== this._activeArenaId) {
          break;
        }
        {
          this._emit(msg.type, msg.payload);
        }
        if (msg.type === MSG.ARENA_END) this._activeArenaId = null;
        break;
      }

      case MSG.ARENA_INPUT:
      case MSG.ARENA_SHOOT: {
        // Visitors never consume command messages; the hub consumes commands and
        // publishes authoritative state snapshots instead.
        break;
      }

      default:
        this._emit('raw-message', msg);
    }
  }

  /**
   * Broadcast a message from hub to all connected visitors
   */
  _broadcastFromHub(msg, excludePeerId = null) {
    if (!this.isHub) return;
    // Protocol-level fixtures historically inject a DataConnection without
    // starting the transport. Production traffic always uses the PeernetJS
    // client once connect() has established the runtime.
    if (!this._peernet) {
      for (const [peerId, conn] of this.connections) {
        if (peerId !== excludePeerId && conn?.open) conn.send?.(msg);
      }
      return;
    }
    if (!this._peernet.client.health().connected) return;
    for (const peerId of this.connections.keys()) {
      if (peerId !== excludePeerId && this.users.has(peerId)) this._sendToPeer(peerId, msg);
    }
  }

  /**
   * Send message to a specific peer
   */
  _sendToPeer(peerId, msg) {
    const conn = this.connections.get(peerId);
    if (!conn) return false;
    if (!this._peernet) {
      if (!conn.open || typeof conn.send !== 'function') return false;
      conn.send(msg);
      return true;
    }
    if (!this._peernet.client.health().connected) return false;
    return this._peernet.client.send(peerId, APP_TOPIC, { ...msg, room: this.lobbyId });
  }

  _isKnownPeer(peerId) {
    return Boolean(peerId) && (peerId === this.myId || this.users.has(peerId));
  }

  _deliverHubMessage(type, payload) {
    const msg = this._createHubMessage(type, payload);
    if (payload.to === this.myId) {
      this._emit(type, msg.payload);
    } else {
      this._sendToPeer(payload.to, msg);
    }
    return msg;
  }

  _endPongSessionsForPeer(peerId) {
    for (const [gameId, session] of this._pongSessions) {
      if (session.initiatorId !== peerId && session.opponentId !== peerId) continue;
      const otherPeerId = session.initiatorId === peerId ? session.opponentId : session.initiatorId;
      this._deliverHubMessage(MSG.PONG_END, {
        gameId,
        from: peerId,
        to: otherPeerId,
        result: { reason: 'peer-disconnected' },
      });
      this._pongSessions.delete(gameId);
    }
  }

  _handlePongInviteFromPeer(requestedPayload, senderId) {
    const sender = this.users.get(senderId);
    const targetId = requestedPayload?.to;
    if (!sender || !this._isKnownPeer(targetId) || targetId === senderId) return null;
    if (this._pongSessions.size >= 64) return null;

    const gameId = requestedPayload.gameId || createSessionId('pong');
    const session = {
      gameId,
      initiatorId: senderId,
      opponentId: targetId,
      status: 'pending',
    };
    this._pongSessions.set(gameId, session);

    return this._deliverHubMessage(MSG.PONG_INVITE, {
      gameId,
      from: senderId,
      fromUsername: sender.username,
      to: targetId,
    });
  }

  _routePongMessage(type, requestedPayload, senderId) {
    const gameId = requestedPayload?.gameId;
    const session = this._pongSessions.get(gameId);
    if (!session) return null;

    const isInitiator = senderId === session.initiatorId;
    const isOpponent = senderId === session.opponentId;
    if (!isInitiator && !isOpponent) return null;

    const expectedTarget = isInitiator ? session.opponentId : session.initiatorId;
    if (requestedPayload.to !== expectedTarget) return null;

    if (type === MSG.PONG_ACCEPT || type === MSG.PONG_DECLINE) {
      if (!isOpponent || session.status !== 'pending') return null;
      session.status = type === MSG.PONG_ACCEPT ? 'active' : 'declined';
    } else {
      if (session.status !== 'active') return null;
      if ([MSG.PONG_STATE, MSG.PONG_SCORE].includes(type) && !isInitiator) return null;
    }

    const payload = {
      ...requestedPayload,
      gameId,
      from: senderId,
      to: expectedTarget,
    };
    const msg = this._deliverHubMessage(type, payload);

    if (type === MSG.PONG_DECLINE || type === MSG.PONG_END) {
      this._pongSessions.delete(gameId);
    }
    return msg;
  }


  _createHubMessage(type, payload = {}) {
    return createMessage(type, {
      ...payload,
      hubSync: {
        hubId: this.myId,
        epoch: this._hubEpoch,
        seq: ++this._hubSyncSeq,
      },
    });
  }

  _shouldAcceptHubSyncedMessage(msg, fromPeerId = null, required = false) {
    const hubSync = msg?.payload?.hubSync;
    const mustBeAuthoritative = required || HUB_AUTHORITATIVE_TYPES.has(msg?.type);
    if (!hubSync || typeof hubSync.seq !== 'number') return !mustBeAuthoritative;

    const expectedHubId = this.lobbyId;
    const hubId = hubSync.hubId || 'unknown-hub';
    if (!this.isHub && expectedHubId && hubId !== expectedHubId) return false;
    if (!this.isHub && fromPeerId && fromPeerId !== expectedHubId) return false;

    const epoch = hubSync.epoch;
    if (typeof epoch !== 'string' || !epoch) return false;
    const epochKey = `${hubId}:${epoch}`;
    if (this._retiredHubEpochs.has(epochKey)) return false;

    const acceptedEpoch = this._acceptedHubEpochById.get(hubId);
    if (acceptedEpoch && acceptedEpoch !== epoch) {
      this._retiredHubEpochs.add(`${hubId}:${acceptedEpoch}`);
      if (this._retiredHubEpochs.size > 64) this._retiredHubEpochs.delete(this._retiredHubEpochs.values().next().value);
    }
    this._acceptedHubEpochById.set(hubId, epoch);

    const key = `${hubId}:${epoch}`;
    const lastSeq = this._lastHubSyncSeqByType.get(key) || 0;
    if (hubSync.seq <= lastSeq) return false;

    this._lastHubSyncSeqByType.set(key, hubSync.seq);
    return true;
  }

  /**
   * Public: Send a chat message to the lobby
   */
  sendChat(text, targetPeerId = null) {
    const chatPayload = {
      from: this.myId,
      username: this.myUser.username,
      color: this.myUser.color,
      text,
    };

    if (this.isHub) {
      if (targetPeerId) {
        // Private from hub
        const privMsg = {
          ...chatPayload,
          to: targetPeerId,
          private: true,
        };
        this.chatMessages.push(privMsg);
        this._sendToPeer(targetPeerId, createMessage(MSG.PRIVATE_CHAT, privMsg));
        this._emit('chat', privMsg);
      } else {
        const msg = { ...chatPayload, private: false };
        this.chatMessages.push(msg);
        this._broadcastFromHub(createMessage(MSG.CHAT, msg));
        this._emit('chat', msg);
      }
    } else {
      // Send to hub for relay
      if (targetPeerId) {
        this._sendToPeer(this.lobbyId, createMessage(MSG.PRIVATE_CHAT, {
          ...chatPayload,
          to: targetPeerId,
        }));
      } else {
        this._sendToPeer(this.lobbyId, createMessage(MSG.CHAT, chatPayload));
      }
    }
  }

  /**
   * Public: Hub broadcasts jump-slide command
   */
  jumpAllToSlide(indexh, indexv) {
    if (!this.isHub) return;
    this._broadcastFromHub(createMessage(MSG.JUMP_SLIDE, { indexh, indexv }));
  }

  /**
   * Public: Hub toggles follow mode
   */
  setFollowMode(active, target = null) {
    if (!this.isHub) return;
    this.followMode = active;
    this._followTarget = target;
    this._broadcastFromHub(createMessage(MSG.FOLLOW_MODE, { active, target }));
    this._emit('follow-mode', { active, target });
  }

  /**
   * Public: Hub starts a poll
   */
  startPoll(poll) {
    if (!this.isHub || !poll?.pollId) return;
    this._activePollId = poll.pollId;
    const msg = this._createHubMessage(MSG.POLL_START, poll);
    this._broadcastFromHub(msg);
    this._emit('poll-start', msg.payload);
  }

  /**
   * Public: Visitor answers a poll
   */
  answerPoll(pollId, answer) {
    if (!pollId || (this._activePollId && pollId !== this._activePollId)) return;
    const msg = createMessage(MSG.POLL_ANSWER, {
      pollId,
      answer,
      from: this.myId,
      username: this.myUser.username,
    });

    if (this.isHub) {
      this._emit('poll-answer', msg.payload);
    } else {
      this._sendToPeer(this.lobbyId, msg);
    }
  }

  /**
   * Public: Send poll results to all
   */
  sendPollResults(results) {
    if (!this.isHub || !results?.pollId || results.pollId !== this._activePollId) return;
    const msg = this._createHubMessage(MSG.POLL_RESULTS, results);
    this._broadcastFromHub(msg);
    this._emit('poll-results', msg.payload);
    this._activePollId = null;
  }

  closePoll(pollId) {
    if (!this.isHub || pollId !== this._activePollId) return false;
    this._activePollId = null;
    return true;
  }

  /**
   * Public: Report local slide change
   */
  reportSlideChange(indexh, indexv) {
    if (this.isHub) return; // Hub doesn't need to report to itself
    this._sendToPeer(this.lobbyId, createMessage(MSG.SLIDE_CHANGE, {
      from: this.myId,
      indexh,
      indexv,
    }));
  }

  /**
   * Public: Update username/color/Arena character
   */
  updateProfile(username, color, arenaCharacter = this.myUser.arenaCharacter) {
    const normalizedUsername = normalizeUsername(username, this.myUser.username);
    const normalizedColor = normalizeColor(color, this.myUser.color);
    const normalizedCharacter = normalizeCharacterType(arenaCharacter);
    this.myUser.username = normalizedUsername;
    this.myUser.color = normalizedColor;
    this.myUser.arenaCharacter = normalizedCharacter;

    if (this.isHub) {
      const u = this.users.get(this.myId);
      if (u) {
        u.username = normalizedUsername;
        u.color = normalizedColor;
        u.arenaCharacter = normalizedCharacter;
      }
      this._broadcastFromHub(createMessage(MSG.USER_LIST, {
        users: this.getUserList(),
      }));
      this._emit('user-list', this.getUserList());
    } else {
      this._sendToPeer(this.lobbyId, createMessage(MSG.USERNAME_UPDATE, {
        id: this.myId,
        username: normalizedUsername,
        color: normalizedColor,
        arenaCharacter: normalizedCharacter,
      }));
    }
  }

  /**
   * Public: Send pong invite
   */
  sendPongInvite(targetPeerId) {
    if (!this._isKnownPeer(targetPeerId) || targetPeerId === this.myId) return null;
    const gameId = createSessionId('pong');
    const payload = {
      gameId,
      from: this.myId,
      fromUsername: this.myUser.username,
      to: targetPeerId,
    };

    if (this.isHub) {
      this._pongSessions.set(gameId, {
        gameId,
        initiatorId: this.myId,
        opponentId: targetPeerId,
        status: 'pending',
      });
      this._deliverHubMessage(MSG.PONG_INVITE, payload);
    } else {
      this._sendToPeer(this.lobbyId, createMessage(MSG.PONG_INVITE, payload));
    }
    return gameId;
  }

  respondToPongInvite(invite, accepted) {
    if (!invite?.gameId || invite.to !== this.myId) return;
    const type = accepted ? MSG.PONG_ACCEPT : MSG.PONG_DECLINE;
    const payload = {
      gameId: invite.gameId,
      from: this.myId,
      fromUsername: this.myUser.username,
      to: invite.from,
    };
    if (this.isHub) {
      return this._routePongMessage(type, payload, this.myId);
    }
    this._sendToPeer(this.lobbyId, createMessage(type, payload));
  }

  /**
   * Public: Send pong move
   */
  sendPongMove(targetPeerId, y, gameId) {
    const payload = {
      gameId,
      from: this.myId,
      to: targetPeerId,
      y,
    };

    if (this.isHub) {
      this._routePongMessage(MSG.PONG_MOVE, payload, this.myId);
    } else {
      this._sendToPeer(this.lobbyId, createMessage(MSG.PONG_MOVE, payload));
    }
  }

  /**
   * Public: Send authoritative pong state through the hub relay
   */
  sendPongState(targetPeerId, state, gameId) {
    const payload = {
      gameId,
      from: this.myId,
      to: targetPeerId,
      state,
    };

    if (this.isHub) {
      this._routePongMessage(MSG.PONG_STATE, payload, this.myId);
    } else {
      this._sendToPeer(this.lobbyId, createMessage(MSG.PONG_STATE, payload));
    }
  }

  sendPongEnd(targetPeerId, result, gameId) {
    const payload = { gameId, from: this.myId, to: targetPeerId, result };
    if (this.isHub) {
      this._routePongMessage(MSG.PONG_END, payload, this.myId);
    } else {
      this._sendToPeer(this.lobbyId, createMessage(MSG.PONG_END, payload));
    }
  }

  /**
   * Public: Hub starts an arena game
   */
  startArena(gameConfig) {
    if (!this.isHub || !gameConfig?.gameId) return;
    this._activeArenaId = gameConfig.gameId;
    this._activeArenaConfig = gameConfig;
    this._latestArenaState = null;
    const msg = this._createHubMessage(MSG.ARENA_START, gameConfig);
    this._broadcastFromHub(msg);
    this._emit('arena-start', msg.payload);
  }

  /**
   * Public: Hub broadcasts arena state
   */
  broadcastArenaState(state) {
    if (!this.isHub || state?.gameId !== this._activeArenaId) return;
    this._latestArenaState = state;
    const msg = this._createHubMessage(MSG.ARENA_STATE, state);
    this._broadcastFromHub(msg);
    // Also emit locally for hub's own game
    this._emit('arena-state', msg.payload);
  }

  /**
   * Public: Send arena input (movement) to hub
   */
  sendArenaInput(input) {
    if (!input?.gameId || input.gameId !== this._activeArenaId) return;
    const msg = createMessage(MSG.ARENA_INPUT, {
      from: this.myId,
      ...input,
    });
    if (this.isHub) {
      this._emit('arena-input', { ...input, from: this.myId });
    } else {
      this._sendToPeer(this.lobbyId, msg);
    }
  }

  /**
   * Public: Send arena shoot to hub
   */
  sendArenaShoot(shoot) {
    if (!shoot?.gameId || shoot.gameId !== this._activeArenaId) return;
    const msg = createMessage(MSG.ARENA_SHOOT, {
      from: this.myId,
      ...shoot,
    });
    if (this.isHub) {
      this._emit('arena-shoot', { ...shoot, from: this.myId });
    } else {
      this._sendToPeer(this.lobbyId, msg);
    }
  }

  /**
   * Public: Hub broadcasts arena hit
   */
  broadcastArenaHit(hit) {
    if (!this.isHub || !this._activeArenaId) return;
    const msg = this._createHubMessage(MSG.ARENA_HIT, {
      ...hit,
      gameId: hit.gameId || this._activeArenaId,
    });
    this._broadcastFromHub(msg);
    this._emit('arena-hit', msg.payload);
  }

  /**
   * Public: Hub broadcasts arena end
   */
  broadcastArenaEnd(results) {
    if (!this.isHub || results?.gameId !== this._activeArenaId) return;
    const msg = this._createHubMessage(MSG.ARENA_END, results);
    this._broadcastFromHub(msg);
    this._emit('arena-end', msg.payload);
    this._activeArenaId = null;
  }

  /**
   * Public: Get user list (for display)
   */
  getUserList() {
    const list = [];
    let selfIncluded = false;
    for (const [id, user] of this.users) {
      if (id === this.myId) selfIncluded = true;
      list.push({
        id: user.id,
        username: user.username,
        color: user.color,
        arenaCharacter: normalizeCharacterType(user.arenaCharacter),
        isHub: user.isHub,
        number: user.number,
      });
    }
    if (!selfIncluded && this.myUser) {
      list.push({
        id: this.myUser.id,
        username: this.myUser.username,
        color: this.myUser.color,
        arenaCharacter: normalizeCharacterType(this.myUser.arenaCharacter),
        isHub: this.myUser.isHub,
        number: this.myUser.number,
      });
    }
    return list.sort((a, b) => {
      if (a.isHub && !b.isHub) return -1;
      if (!a.isHub && b.isHub) return 1;
      return (a.number || 0) - (b.number || 0);
    });
  }

  /**
   * Public: Go offline / come back online
   */
  goOffline() {
    if (this._peernet) this._peernet.client.stop();
    this._emit('disconnected', { peerId: this.lobbyId, reason: 'offline' });
  }

  goOnline() {
    if (this._peernet) this._peernet.client.reconnect();
  }

  /**
   * Public: Destroy and clean up
   */
  destroy() {
    this._destroyed = true;
    if (this._peernet && !this.isHub) this._sendToPeer(this.lobbyId, createMessage(MSG.LEAVE, { id: this.myId, username: this.myUser?.username }));
    if (this._peernet) this._peernet.client.destroy();
    this._peernet = null;
    this.connections.clear();
    this.users.clear();
    this.listeners.clear();
  }
}
