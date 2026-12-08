// A Jam world: N peers, each a real background.js service worker plus a
// music.youtube.com tab running the real page.js, joined through the real
// relay on virtual time. Peers have their own clock skew and network.
import vm from 'node:vm';
import { join } from 'node:path';
import { Sim, EXT, timers, makeDate, fakeCrypto, jsonClone, loadModule, loadScript, MACHINE_HOOK } from './core.mjs';
import { createRelay, socketClass } from './relay.mjs';
import { createTab, catalog } from './ytm.mjs';

function event() {
  const fns = [];
  return {
    addListener: fn => fns.push(fn),
    removeListener: fn => { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
    fns
  };
}

// chrome.storage: JSON values, async, operations applied in order. `delay`
// gives each call a few ms of latency (FIFO, like Chrome's storage thread).
function storageArea(map, delay = fn => Promise.resolve().then(fn)) {
  const pick = keys => {
    if (keys == null) return Object.fromEntries(map);
    const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    const out = {};
    for (const k of list) if (map.has(k)) out[k] = jsonClone(map.get(k));
    return out;
  };
  return {
    get: keys => delay(() => pick(keys)),
    set: items => { const copy = jsonClone(items); return delay(() => { for (const [k, v] of Object.entries(copy)) map.set(k, v); }); },
    remove: keys => delay(() => { for (const k of [].concat(keys)) map.delete(k); }),
    clear: () => delay(() => map.clear())
  };
}

// A runtime.Port pair; messages are JSON-serialized and arrive in order.
function portPair(sim, name) {
  const make = () => ({ name, onMessage: event(), onDisconnect: event(), peer: null, dead: false });
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  for (const end of [a, b]) {
    end.postMessage = message => {
      if (end.dead) throw new Error('Attempting to use a disconnected port object');
      const copy = jsonClone(message);
      sim.after(0, () => { if (!end.peer.dead) for (const fn of [...end.peer.onMessage.fns]) fn(jsonClone(copy), end.peer); }, 'port');
    };
    end.disconnect = () => {
      if (end.dead) return;
      end.dead = true;
      end.peer.dead = true;
      sim.after(0, () => { for (const fn of end.peer.onDisconnect.fns) fn(end.peer); }, 'port');
    };
  }
  return [a, b];
}

export async function createWorld({ seed = 1, peers = 2, latency, skews, tabs = [], songs: nSongs = 12, fetchImpl } = {}) {
  const sim = new Sim(seed);
  const rand = sim.rand;
  const songs = catalog(rand, nSongs);
  const relayLatency = latency || (() => rand.int(10, 120));
  // Machine reports from every context: { kind, name, from, event, to, owner, at }.
  const machineLog = [];
  // `alive`: a stopped worker runs nothing in Chrome; a report from one means
  // the simulation let dead code run (the monitor flags it).
  const machineHook = (owner, alive = () => true) => event => machineLog.push({ ...event, owner, at: sim.now, ...(alive() ? {} : { dead: true }) });
  const relay = await createRelay(sim, { latency: relayLatency, machineHook: machineHook('relay') });
  const world = { sim, rand, songs, relay, peers: [], machineLog };

  async function startWorker(peer) {
    const t = timers(sim, `bg-${peer.label}`);
    let storageAt = 0;
    const storageDelay = fn => new Promise(resolve => {
      storageAt = Math.max(storageAt, sim.now + rand.int(1, 25));
      // A write already issued lands even if the worker stops meanwhile (the
      // browser does it); the worker's code waiting on it never resumes.
      sim.schedule(storageAt, () => { const value = fn(); if (!t.dead) resolve(value); }, `storage-${peer.label}`);
    });
    const chrome = {
      storage: { local: storageArea(peer.local, storageDelay), session: storageArea(peer.session, storageDelay) },
      runtime: {
        onConnect: event(), onMessage: event(), onInstalled: event(),
        sendMessage: async () => undefined,
        getURL: p => `chrome-extension://sim/${p}`,
        reload() { peer.reloads.push(sim.now); }
      },
      alarms: { get: async () => ({ name: 'update-check' }), create() {}, onAlarm: event() },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
      tabs: { query: async () => [], reload() {} }
    };
    // fetch honors AbortSignal.timeout on virtual time; fetchImpl may return
    // a response, throw (network error) or return 'hang' (never answers).
    const fetchFn = (url, init = {}) => new Promise((resolve, reject) => {
      peer.fetches.push(String(url));
      const signal = init.signal;
      const abort = () => reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort);
      Promise.resolve()
        .then(() => (fetchImpl ? fetchImpl(String(url), init, peer) : null))
        .then(respond => {
          if (respond === 'hang') return;
          respond ||= { ok: false, status: 404, json: async () => null, text: async () => '' };
          sim.after(rand.int(20, 300), () => !t.dead && resolve(respond), `bg-${peer.label}`);
        }, error => sim.after(rand.int(20, 300), () => !t.dead && reject(error), `bg-${peer.label}`));
    });
    const AbortSignal = {
      timeout(ms) {
        const fns = [];
        const signal = { aborted: false, addEventListener: (type, fn) => type === 'abort' && fns.push(fn) };
        t.setTimeout(() => { signal.aborted = true; for (const fn of fns) fn(); }, ms);
        return signal;
      }
    };
    const context = vm.createContext({
      chrome,
      WebSocket: socketClass(sim, relay, ws => { if (!t.dead) peer.ws = ws; }),
      crypto: fakeCrypto(rand),
      Date: makeDate(() => sim.now + peer.skew),
      setTimeout: t.setTimeout, clearTimeout: t.clearTimeout, setInterval: t.setInterval, clearInterval: t.clearInterval,
      TextEncoder, TextDecoder, btoa, atob, URL,
      fetch: fetchFn,
      AbortSignal,
      console: { log() {}, warn() {}, error() {}, debug() {} },
      performance: { now: () => sim.now }
    });
    context.self = context;
    context.globalThis = context;
    context[MACHINE_HOOK] = machineHook(`bg-${peer.label}`, () => peer.worker?.context === context);
    peer.worker = { chrome, timers: t, context };
    await loadModule(join(EXT, 'background.js'), context);
  }

  async function killWorker(peer) {
    const w = peer.worker;
    if (!w) return;
    w.timers.dispose();
    peer.worker = null;
    // Chrome closes the dead worker's socket and ports.
    const ws = peer.ws;
    peer.ws = null;
    if (ws?.conn) relay.up(ws.conn, { close: { code: 1001, reason: 'worker stopped' } });
    if (ws) ws.readyState = 3;
    for (const port of peer.workerPorts) port.disconnect();
    peer.workerPorts = [];
  }

  // Runs the real extension/bridge.js in its own isolated-world vm context per tab.
  function mountBridge(peer, tab) {
    const contentTimers = timers(sim, `content-${peer.label}`);
    const origDispose = tab.dispose;
    tab.dispose = () => {
      contentTimers.dispose();
      origDispose();
    };
    const wrapEvent = ev => ({
      ...ev,
      addListener: fn => ev.addListener((...args) => { if (!contentTimers.dead) fn(...args); })
    });
    const contentChrome = {
      runtime: {
        id: 'sim-ext',
        connect({ name } = {}) {
          if (!contentChrome.runtime.id) throw new Error('Extension context invalidated.');
          if (contentTimers.dead) throw new Error('Tab closed');
          if (!peer.worker) throw new Error('Could not establish connection. Receiving end does not exist.');
          const [content, bg] = portPair(sim, name || 'ytm-jam');
          content.onMessage = wrapEvent(content.onMessage);
          content.onDisconnect = wrapEvent(content.onDisconnect);
          peer.workerPorts.push(bg);
          const worker = peer.worker;
          sim.after(0, () => {
            if (peer.worker !== worker || bg.dead) return;
            for (const fn of worker.chrome.runtime.onConnect.fns) fn(bg);
          }, 'port');
          return content;
        }
      }
    };
    const context = vm.createContext({
      chrome: contentChrome,
      Date: makeDate(() => sim.now + peer.skew),
      setTimeout: contentTimers.setTimeout,
      clearTimeout: contentTimers.clearTimeout,
      setInterval: contentTimers.setInterval,
      clearInterval: contentTimers.clearInterval,
      console: { log() {}, warn() {}, error() {}, debug() {} }
    });
    context.globalThis = context;
    context[MACHINE_HOOK] = machineHook(`content-${peer.label}`, () => !contentTimers.dead);
    loadScript(join(EXT, 'machine.js'), context);
    loadScript(join(EXT, 'bridge.js'), context);
    const bridge = context.ytmJamBridge({
      name: 'ytm-jam',
      onPort(p) {
        if (peer.tab === tab) peer.bridge = p;
      },
      onMessage(message) {
        if (tab.dead) return;
        if (message.type === 'jam') peer.panel.jam = message.jam;
        else if (message.type === 'chat') { peer.panel.chat = message.messages; peer.panel.live.push(...(message.live || [])); }
        else if (message.type === 'lyrics') peer.panel.lyrics = message.lyrics;
        else {
          if (message.type === 'target') peer.panel.target = message.play || null;
          tab.toPage(JSON.stringify(message));
        }
      },
      // content.js's standDown(): the page leaves the Jam, the panel closes.
      onInvalidate() {
        sim.after(0, () => {
          if (tab.dead) return;
          peer.panel.jam = null;
          peer.panel.target = null;
          peer.panel.chat = [];
          peer.panel.lyrics = null;
          tab.toPage(JSON.stringify({ type: 'target', play: null }));
        }, 'content');
      }
    });
    tab.content = { bridge, chrome: contentChrome, context, timers: contentTimers };
    peer.contentBridge = bridge;
  }

  function post(peer, message) {
    return peer.contentBridge ? peer.contentBridge.post(message) : false;
  }

  function openTab(peer, opts = {}) {
    peer.tab?.dispose();
    peer.bridge = null;
    peer.contentBridge = null;
    // A fresh tab knows nothing until its worker pushes: keep the mirror
    // from telling the monitors a Jam is open when nobody told this tab.
    peer.panel.jam = null;
    peer.panel.target = null;
    const tab = createTab(sim, rand, songs, { ...peer.tabOpts, ...opts }, {
      skew: peer.skew,
      log: line => peer.log.push(`${sim.now} ${line}`),
      machineHook: machineHook(`page-${peer.label}`)
    });
    peer.tab = tab;
    tab.onFromPage(event => {
      const message = JSON.parse(event.detail);
      if (message.type === 'toast') return void peer.panel.toasts.push({ at: sim.now, text: message.text });
      if (message.type === 'intent') peer.intents.push({ at: sim.now, intent: message.intent, lastInput: peer.lastInput });
      post(peer, message);
    });
    tab.open(opts.videoId || songs.songs[0].videoId);
    mountBridge(peer, tab);
    return tab;
  }

  for (let i = 0; i < peers; i++) {
    const label = String.fromCharCode(65 + i);
    const peer = {
      label, index: i,
      skew: skews ? skews[i] : rand.int(-3000, 3000),
      tabOpts: tabs[i] || {},
      local: new Map([['relay', 'http://relay.sim']]),
      session: new Map(),
      worker: null, ws: null, workerPorts: [], bridge: null, contentBridge: null, tab: null,
      panel: { jam: null, chat: [], live: [], lyrics: null, target: null, toasts: [] },
      intents: [], log: [], lastInput: -Infinity, fetches: [], reloads: []
    };
    world.peers.push(peer);
    await startWorker(peer);
    openTab(peer);
  }
  await sim.run(500);

  // ---------- actions a person takes ----------
  const popup = (peer, message) => new Promise(resolve => {
    const fns = peer.worker?.chrome.runtime.onMessage.fns || [];
    if (!fns.length) return resolve(null);
    let replied = false;
    for (const fn of fns) fn(message, {}, value => { replied = true; resolve(value); });
    sim.after(5000, () => !replied && resolve(null), 'popup');
  });
  const touch = peer => { peer.lastInput = sim.now; };

  Object.assign(world, {
    run: ms => sim.run(ms),
    until: (pred, ms) => sim.until(pred, ms),
    async popup(peer, message) {
      touch(peer);
      const reply = popup(peer, message);
      await sim.until(() => false, 50);
      return reply;
    },
    async start(peer = world.peers[0], name = 'Host') {
      touch(peer);
      let reply = null;
      popup(peer, { type: 'start', name }).then(r => { reply = r; });
      await sim.until(() => reply, 5000);
      await sim.run(300);
      return reply;
    },
    async join(peer, code, name) {
      touch(peer);
      let reply = null;
      popup(peer, { type: 'join', code, name: name || `Guest ${peer.label}` }).then(r => { reply = r; });
      await sim.until(() => reply, 5000);
      return reply;
    },
    async status(peer) {
      let reply = null;
      popup(peer, { type: 'status-probe' }).then(r => { reply = r; });
      await sim.until(() => reply, 5000);
      return reply;
    },
    async leave(peer) {
      touch(peer);
      let reply = null;
      popup(peer, { type: 'leave' }).then(r => { reply = r || {}; });
      await sim.until(() => reply, 5000);
      return reply;
    },
    // The page's main thread is busy for ms (a slow laptop, a heavy page):
    // the extension and YouTube Music run nothing meanwhile; media plays on.
    blockMain(peer, ms) { peer.tab.block(ms); },
    click(peer, name) { touch(peer); return peer.tab.input.click(name); },
    key(peer, key, opts) { touch(peer); return peer.tab.input.key(key, opts); },
    scrub(peer, value) { touch(peer); return peer.tab.input.scrub(value); },
    scrubDown(peer, value) { touch(peer); return peer.tab.input.scrubDown(value); },
    scrubUp(peer, node) { touch(peer); return peer.tab.input.scrubUp(node); },
    scrubCancel(peer, node) { touch(peer); return peer.tab.input.scrubCancel(node); },
    scrubChange(peer, node, value) { touch(peer); return peer.tab.input.scrubChange(node, value); },
    pick(peer, videoId) { touch(peer); return peer.tab.input.pick(videoId); },
    queueMenu(peer, videoId, next, how) { touch(peer); return peer.tab.input.queueMenu(videoId, next, how); },
    mediaKey(peer, action, details) { touch(peer); return peer.tab.input.mediaKey(action, details); },
    panelKey(peer, key, on) { touch(peer); return peer.tab.input.panelKey(key, on); },
    panelIntent(peer, intent) { touch(peer); post(peer, { type: 'intent', intent }); },
    chat(peer, text) { touch(peer); post(peer, { type: 'chat', text }); },
    lyricsShift(peer, delta) { touch(peer); post(peer, { type: 'lyrics-shift', videoId: peer.panel.lyrics?.videoId, delta }); },
    // `during(fn, ms)`: run fn ms after the worker stops (a press mid-restart).
    // The worker stops running (Chrome ended it, or the laptop slept) without
    // anyone telling the relay: its socket gets no more callbacks and its
    // ports close, but the network decides what the relay hears. A worker
    // that only lost its timers would still run socket and port handlers.
    freezeWorker(peer) {
      const w = peer.worker;
      if (!w) return;
      w.timers.dispose();
      peer.worker = null;
      const ws = peer.ws;
      peer.ws = null;
      if (ws) { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; ws.readyState = 3; }
      for (const port of peer.workerPorts) port.disconnect();
      peer.workerPorts = [];
    },
    async restartWorker(peer, downMs = 300, during) {
      await killWorker(peer);
      if (during) sim.after(during.ms, during.fn, 'test');
      sim.after(downMs, () => startWorker(peer).catch(e => sim.fail(`bg-${peer.label}`, e)), 'chrome');
      await sim.run(downMs + 50);
    },
    // The extension reloaded or updated under the open tab (chrome://extensions,
    // an update): its content scripts lose the runtime and Chrome closes their
    // ports. No new worker comes back here; the test starts one if it needs it.
    reloadExtension(peer) {
      peer.tab.content.chrome.runtime.id = undefined;
      world.freezeWorker(peer);
    },
    reloadTab(peer, opts) {
      touch(peer);
      peer.bridge?.disconnect();
      return openTab(peer, { videoId: peer.tab.model.dataId || undefined, ...opts });
    },
    // Opens a second YTM tab while the first port is still connected, so
    // onConnect replaces `port` before onDisconnect fires.
    openTab(peer, opts = {}) {
      touch(peer);
      return openTab(peer, { videoId: peer.tab?.model.dataId || undefined, ...opts });
    },
    closeTab(peer) {
      peer.tab?.dispose();
      peer.bridge?.disconnect();
      peer.bridge = null;
      peer.contentBridge = null;
      peer.panel.jam = null;
      peer.panel.target = null;
    },
    dropNetwork(peer, how = 'clean', clientNotices, serverNotices) {
      const conn = peer.ws?.conn;
      if (!conn) return false;
      if (how === 'clean') relay.dropClean(conn, clientNotices ?? 300);
      else relay.dropSilent(conn, clientNotices, serverNotices);
      return true;
    },
    // ---------- observation ----------
    stored(peer) {
      const jam = peer.session.get('jam');
      return jam ? jsonClone(jam) : null;
    },
    player(peer) {
      const t = peer.tab;
      return { videoId: t.model.dataId, time: t.current(), paused: t.model.paused, state: t.model.state, readyState: t.model.readyState, rate: t.model.rate, duration: t.model.duration };
    },
    serverNow: () => sim.now
  });
  return world;
}
