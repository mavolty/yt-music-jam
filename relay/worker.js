// Relay for YT Music Jam. It never sees song data: peers exchange AES-GCM
// frames derived from the room code. The relay only knows who is host,
// forwards frames, answers clock pings and ends the room when the host leaves.

import '../extension/machine.js';
const machine = globalThis.ytmJamMachine;

const ROOM_TTL = 12 * 60 * 60 * 1000;
const HOST_GRACE = 30 * 1000;
const MAX_PEERS = 8;
const MAX_FRAME = 64 * 1024;

// A room's life. HOST_CONNECT/GUEST_CONNECT are WebSocket upgrades, HOST_LEFT
// the last host socket closing, HOST_END the host's end frame, ALARM the
// object's single alarm. Refused knocks (missing, taken, full, ended) never
// reach the machine, so a refusal it reports always means a bug. The facts
// live in the same storage keys the previous release wrote ('meta', plus
// 'hostGoneAt' while the host is away), so a room that was live before an
// update keeps working and a rollback reads the same.
const ROOM_MACHINE = {
  empty: { HOST_CONNECT: 'active' },
  active: { HOST_CONNECT: 'active', GUEST_CONNECT: 'active', HOST_LEFT: 'hostAway', HOST_END: 'ended', ALARM: 'ended' },
  hostAway: { HOST_CONNECT: 'active', GUEST_CONNECT: 'hostAway', HOST_END: 'ended', ALARM: 'ended' },
  ended: {}
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/rooms\/([a-f0-9]{32})$/);
    if (!match) return new Response('YT Music Jam relay', { status: url.pathname === '/' ? 200 : 404 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    return env.ROOMS.get(env.ROOMS.idFromName(match[1])).fetch(request);
  }
};

export class Room {
  constructor(state) {
    this.state = state;
    // A rebuilt Room (a deploy, or the runtime evicting the object) reads
    // its life back from storage before any event is delivered; the
    // platform holds other events off while this runs.
    state.blockConcurrencyWhile(async () => {
      const [meta, hostGoneAt] = await Promise.all([state.storage.get('meta'), state.storage.get('hostGoneAt')]);
      // The machine is born at its design initial and replays the history
      // storage implies, on the same events that got the room there.
      this.room = machine('room', 'empty', ROOM_MACHINE);
      if (meta) {
        this.room.go('HOST_CONNECT', { host: meta.host, expires: meta.expires });
        if (meta.ended) this.room.go('HOST_END', { ...this.room.data });
        else if (hostGoneAt) this.room.go('HOST_LEFT', { ...this.room.data, hostGoneAt });
        await this.syncAlarm();
      }
    });
  }

  // The alarm is derived from the state alone, and this is the only writer:
  // the TTL while the host is here; while it is away, whichever comes first
  // of the TTL and the grace. A leftover alarm from a state the room has
  // left is replaced by this on every move.
  async syncAlarm() {
    const { state, data } = this.room;
    const due = state === 'active' ? data.expires
      : state === 'hostAway' ? Math.min(data.expires, data.hostGoneAt + HOST_GRACE)
      : null;
    if (await this.state.storage.getAlarm() === due) return;
    if (due !== null) await this.state.storage.setAlarm(due);
    else await this.state.storage.deleteAlarm();
  }

  // Storage mirrors the machine, in the previous release's keys.
  async persist() {
    const { state, data } = this.room;
    if (state === 'empty') return; // a room record is born with its host
    if (state === 'ended') {
      await this.state.storage.delete('hostGoneAt');
      await this.state.storage.put('meta', { ...data, ended: true });
      return;
    }
    await this.state.storage.put('meta', { host: data.host, expires: data.expires });
    await (state === 'hostAway'
      ? this.state.storage.put('hostGoneAt', data.hostGoneAt)
      : this.state.storage.delete('hostGoneAt')); // a stale mark would cut the next grace short
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
    const peer = (url.searchParams.get('peer') || '').slice(0, 64);
    if (!peer) return new Response('Missing peer', { status: 400 });

    const now = Date.now();
    const refuse = reason => {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.send(JSON.stringify({ t: 'refused', reason }));
      server.close(4000, reason);
      return new Response(null, { status: 101, webSocket: client });
    };

    const wasEnded = this.room.is('ended');
    // A knock past the TTL ends the room here, whoever knocked: the alarm
    // can only be a moment late.
    if (!wasEnded && !this.room.is('empty') && now >= this.room.data.expires) {
      this.room.go('ALARM', { host: this.room.data.host, expires: this.room.data.expires });
      await this.end();
    }
    if (this.room.is('ended')) return refuse(wasEnded ? 'ended' : 'expired');

    if (role === 'host') {
      if (!this.room.is('empty') && this.room.data.host !== peer) return refuse('taken');
    } else if (this.room.is('empty')) {
      return refuse('missing');
    }

    const others = this.liveSockets().filter(ws => this.tag(ws).peer !== peer);
    if (others.length >= MAX_PEERS) return refuse('full');

    if (role === 'host') {
      const expires = this.room.is('empty') ? now + ROOM_TTL : this.room.data.expires;
      this.room.go('HOST_CONNECT', { host: peer, expires });
    } else {
      this.room.go('GUEST_CONNECT', this.room.data);
    }

    // A peer that reconnects replaces its own stale socket; mark it so it is
    // ignored while CLOSING in getWebSockets().
    for (const ws of this.liveSockets()) {
      if (this.tag(ws).peer !== peer) continue;
      ws.serializeAttachment({ ...this.tag(ws), replaced: true });
      ws.close(4001, 'replaced');
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ peer, role });
    await this.persist();
    await this.syncAlarm();
    this.presence();
    return new Response(null, { status: 101, webSocket: client });
  }

  tag(ws) {
    return ws.deserializeAttachment() || {};
  }

  liveSockets(leaving) {
    return this.state.getWebSockets().filter(ws => ws !== leaving && !this.tag(ws).replaced);
  }

  presence(leaving) {
    const sockets = this.liveSockets(leaving);
    const frame = JSON.stringify({ t: 'peers', peers: sockets.map(ws => this.tag(ws)) });
    for (const ws of sockets) {
      try { ws.send(frame); } catch {}
    }
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string' || data.length > MAX_FRAME) return;
    if (data.startsWith('{"t":"ping"')) {
      // Clock sync: reply with server time as close to receipt as possible.
      const { c } = JSON.parse(data);
      ws.send(`{"t":"pong","c":${Number(c)},"s":${Date.now()}}`);
      return;
    }
    if (this.room.is('ended')) return;
    if (data === '{"t":"end"}') {
      // The host ends the room for everyone.
      if (this.tag(ws).role === 'host' && this.room.go('HOST_END', { host: this.room.data.host, expires: this.room.data.expires })) {
        await this.end();
      }
      return;
    }
    for (const peer of this.liveSockets(ws)) peer.send(data);
  }

  async webSocketClose(ws) {
    await this.left(ws);
  }

  async webSocketError(ws) {
    await this.left(ws);
  }

  async left(ws) {
    const { role, peer, replaced } = this.tag(ws);
    if (replaced) return;
    const stillHere = this.liveSockets(ws).some(other => this.tag(other).peer === peer);
    // The last host socket is gone: hold the room open a short grace for the
    // host's browser to reconnect. Only `active` listens: a host socket
    // closing while the grace is already running must not push the deadline
    // out, and one closing after the end must not wake the room.
    if (role === 'host' && !stillHere && this.room.is('active')) {
      this.room.go('HOST_LEFT', { ...this.room.data, hostGoneAt: Date.now() });
      await this.persist();
      await this.syncAlarm();
    }
    if (!this.room.is('ended')) this.presence(ws);
  }

  async alarm() {
    if (!this.room.is('active', 'hostAway')) return this.syncAlarm(); // empty, or stale after the end
    const { data } = this.room;
    const due = this.room.is('hostAway') ? Math.min(data.expires, data.hostGoneAt + HOST_GRACE) : data.expires;
    if (Date.now() < due) return this.syncAlarm(); // fired early: put it back, nothing ends
    this.room.go('ALARM', { host: data.host, expires: data.expires });
    await this.end();
  }

  async end() {
    await this.persist(); // the tombstone, and nothing else
    await this.syncAlarm(); // an ended room wakes nobody
    for (const ws of this.liveSockets()) {
      try { ws.send('{"t":"ended"}'); } catch {}
      try { ws.close(4002, 'ended'); } catch {}
    }
  }
}
