// Deterministic signaling boundary: actual PeerJS clients create their own
// WebSockets and negotiate their own native RTCPeerConnections. Only the
// PeerServer rendezvous messages are simulated here; no application payload
// is relayed by this harness. External PeerServer is covered separately.
export async function installPeerJsSignaling(context) {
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
        // A real PeerServer expires offers addressed to an absent fixed-ID hub.
        // PeernetLobby uses this peer-unavailable signal to elect the first
        // visitor as hub; indefinitely queueing the OFFER stalls election.
        if (typeof msg.dst === 'string' && msg.dst.startsWith('reveal-lobby-')) {
          setTimeout(() => {
            if (!registered.has(msg.dst) && registered.get(id) === socket) {
              socket.send(JSON.stringify({ type: 'EXPIRE', src: msg.dst }));
            }
          }, 75);
        }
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
