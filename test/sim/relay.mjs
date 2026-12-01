// Hosts the real relay/worker.js Room class on a fake Durable Object, behind
// a network model: per-connection FIFO links with latency, clean drops (both
// ends see a close soon) and silent drops (half-open TCP: frames vanish and
// each end notices only after its own timeout, possibly never).
import vm from 'node:vm';
import { RELAY_FILE, loadModule, makeDate, MACHINE_HOOK } from './core.mjs';

export const MAX_FRAME = 64 * 1024;

export async function createRelay(sim, { latency = () => 30, machineHook } = {}) {
  const byServer = new WeakMap();
  const context = vm.createContext({
    Date: makeDate(() => sim.now),
    URL,
    console: { log() {}, error() {}, warn() {} },
    Response: class Response {
      constructor(body, init = {}) {
        this.status = init.status ?? 200;
        this.webSocket = init.webSocket || null;
      }
    },
    WebSocketPair: function WebSocketPair() {
      const conn = newConn();
      return { 0: conn.client, 1: conn.server };
    }
  });
  context[MACHINE_HOOK] = machineHook;
  const { Room } = (await loadModule(RELAY_FILE, context)).namespace;
  const rooms = new Map();
  const log = { frames: 0, dropped: [], refused: [] };

  function newConn() {
    const conn = {
      dead: false,
      serverClosed: false,
      bound: null,
      pendingToClient: [],
      lastUp: 0,
      lastDown: 0,
      attachment: null,
      entry: null
    };
    conn.server = {
      accept() {},
      serializeAttachment(value) { conn.attachment = structuredClone(value); },
      deserializeAttachment() { return conn.attachment; },
      send(data) {
        if (conn.serverClosed) throw new Error('WebSocket is closed');
        down(conn, { data });
      },
      close(code, reason) {
        if (conn.serverClosed) return;
        conn.serverClosed = true;
        const entry = conn.entry;
        down(conn, { close: { code, reason } });
        // A server-closed socket stays in getWebSockets() while CLOSING, until
        // the close completes and the runtime delivers webSocketClose.
        // A socket the room never accepted (a refusal) has no handler.
        if (entry) sim.after(latency(), () => {
          entry.sockets.delete(conn);
          withRoom(entry, room => room.webSocketClose(conn.server, code, reason, true)).catch(e => sim.fail('relay', e));
        }, 'net');
      }
    };
    conn.client = { conn };
    byServer.set(conn.server, conn);
    return conn;
  }

  function down(conn, frame) {
    if (conn.dead) return;
    if (!conn.bound) return void conn.pendingToClient.push(frame);
    const at = Math.max(conn.lastDown, sim.now + latency());
    conn.lastDown = at;
    sim.schedule(at, () => {
      if (!conn.dead) conn.bound._deliver(frame);
    }, 'net');
  }

  function serverLost(conn, how) {
    if (conn.serverClosed || !conn.entry) return;
    conn.serverClosed = true;
    conn.entry.sockets.delete(conn);
    const op = room => (how === 'close'
      ? room.webSocketClose(conn.server, 1000, '', true)
      : room.webSocketError(conn.server, new Error(how)));
    withRoom(conn.entry, op).catch(e => sim.fail('relay', e));
  }

  function up(conn, frame) {
    if (conn.dead || conn.serverClosed) return;
    const at = Math.max(conn.lastUp, sim.now + latency());
    conn.lastUp = at;
    sim.schedule(at, () => {
      if (conn.dead || conn.serverClosed || !conn.entry) return;
      if (frame.close) return serverLost(conn, 'close');
      log.frames++;
      if (frame.data.length > MAX_FRAME) log.dropped.push({ at: sim.now, size: frame.data.length });
      withRoom(conn.entry, room => room.webSocketMessage(conn.server, frame.data)).catch(e => sim.fail('relay', e));
    }, 'net');
  }

  function roomFor(roomId) {
    if (rooms.has(roomId)) return rooms.get(roomId);
    const entry = { sockets: new Set(), storage: new Map(), alarmId: 0, alarmAt: null, alarmReads: 0, alarmWrites: 0, deleteAlls: 0, room: null, ready: null };
    rooms.set(roomId, entry);
    return entry;
  }

  function scheduleAlarm(entry, time) {
    if (entry.alarmId) sim.cancel(entry.alarmId);
    entry.alarmAt = time;
    entry.alarmId = sim.schedule(time, () => {
      entry.alarmId = 0;
      entry.alarmAt = null;
      withRoom(entry, room => room.alarm()).catch(e => sim.fail('relay', e));
    }, 'relay-alarm');
  }

  // The Durable Object state of one room: its storage and hibernating
  // sockets. blockConcurrencyWhile holds every event back until the callback
  // settles, as the platform does while a rebuilt Room rehydrates.
  function makeState(entry) {
    const clone = v => (v === undefined ? undefined : structuredClone(v));
    return {
      storage: {
        get: async key => clone(entry.storage.get(key)),
        put: async (key, value) => void entry.storage.set(key, clone(value)),
        delete: async key => entry.storage.delete(key),
        deleteAll: async () => { entry.deleteAlls++; entry.storage.clear(); },
        getAlarm: async () => { entry.alarmReads++; return entry.alarmAt; },
        // One alarm per room: setAlarm replaces it, deleteAlarm cancels it;
        // it fires room.alarm() on virtual time.
        setAlarm: async time => {
          entry.alarmWrites++;
          scheduleAlarm(entry, time);
        },
        deleteAlarm: async () => {
          entry.alarmWrites++;
          if (entry.alarmId) sim.cancel(entry.alarmId);
          entry.alarmId = 0;
          entry.alarmAt = null;
        }
      },
      getWebSockets: () => [...entry.sockets].map(c => c.server),
      acceptWebSocket(server) {
        const conn = byServer.get(server);
        conn.entry = entry;
        entry.sockets.add(conn);
      },
      blockConcurrencyWhile: fn => {
        entry.ready = (entry.ready ?? Promise.resolve()).then(fn);
        return entry.ready;
      }
    };
  }

  // An event reaches the room's Room, rebuilding the object first when a
  // deploy or eviction wiped it (storage, the alarm and hibernating sockets
  // survive both).
  function withRoom(entry, op) {
    const room = entry.room ?? (entry.room = new Room(makeState(entry)));
    return Promise.resolve(entry.ready).then(() => op(room));
  }

  async function connect(url) {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/rooms\/([a-f0-9]{32})$/);
    if (!match) throw new Error(`bad relay url ${url}`);
    const entry = roomFor(match[1]);
    const response = await withRoom(entry, room => room.fetch({ url: parsed.href, headers: { get: () => 'websocket' } }));
    const conn = response.webSocket.conn;
    if (!conn.entry) {
      conn.entry = entry; // refused: only the refusal and close remain to deliver
      log.refused.push({ at: sim.now, reason: conn.pendingToClient[0]?.data });
    }
    return conn;
  }

  return {
    rooms, log, connect, up,
    // Evict the Room object the way a relay deploy or the runtime does:
    // what was persisted stays, the next event rebuilds from it.
    redeploy(roomId) {
      const entry = rooms.get(roomId);
      if (!entry) return false;
      entry.room = null;
      entry.ready = null;
      return true;
    },
    setAlarm(roomId, time) {
      const entry = rooms.get(roomId);
      if (!entry) return false;
      scheduleAlarm(entry, time);
      return true;
    },
    bind(conn, socket) {
      conn.bound = socket;
      for (const frame of conn.pendingToClient.splice(0)) down(conn, frame);
    },
    // Wi-Fi switch, laptop lid: both ends learn soon.
    dropClean(conn, notice = 300) {
      if (conn.dead) return;
      conn.dead = true;
      sim.after(notice, () => conn.bound?._deliver({ close: { code: 1006, reason: 'network' } }, true), 'net');
      sim.after(notice, () => serverLost(conn, 'network'), 'net');
    },
    // Half-open TCP: frames vanish; each end notices after its own timeout
    // (Infinity = never, unless the code has its own heartbeat timeout).
    dropSilent(conn, clientNotices = Infinity, serverNotices = Infinity) {
      if (conn.dead) return;
      conn.dead = true;
      if (Number.isFinite(clientNotices)) sim.after(clientNotices, () => conn.bound?._deliver({ close: { code: 1006, reason: 'timeout' } }, true), 'net');
      if (Number.isFinite(serverNotices)) sim.after(serverNotices, () => serverLost(conn, 'timeout'), 'net');
    }
  };
}

// The WebSocket class a service worker sees.
export function socketClass(sim, relay, track) {
  return class WebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      this.conn = null;
      track?.(this);
      relay.attempts = (relay.attempts || 0) + 1;
      // The relay cannot be reached (it is down, or this network is): the
      // browser fails the socket after a moment with 1006, never opening it.
      if (relay.unreachable) {
        sim.after(sim.rand.int(20, 200), () => this._deliver({ close: { code: 1006, reason: 'unreachable' } }, true), 'net');
        return;
      }
      relay.connect(url).then(conn => {
        this.conn = conn;
        if (this.readyState >= 2) return relay.up(conn, { close: { code: 1000, reason: 'closed early' } });
        relay.bind(conn, this);
        sim.after(0, () => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.({});
        }, 'net');
      }, error => sim.fail('ws-connect', error));
    }

    send(data) {
      if (this.readyState !== 1) throw new Error('InvalidStateError: WebSocket is not open');
      relay.up(this.conn, { data });
    }

    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      if (this.conn) relay.up(this.conn, { close: { code, reason } });
      sim.after(1, () => this._deliver({ close: { code, reason } }, true), 'net');
    }

    _deliver(frame, local = false) {
      if (this.readyState === 3) return;
      if (frame.close) {
        if (!local && this.readyState === 0) return void sim.after(1, () => this._deliver(frame), 'net');
        this.readyState = 3;
        this.onclose?.({ code: frame.close.code, reason: frame.close.reason });
        return;
      }
      if (this.readyState === 0) return void sim.after(1, () => this._deliver(frame), 'net');
      if (this.readyState === 1) this.onmessage?.({ data: frame.data });
    }
  };
}
