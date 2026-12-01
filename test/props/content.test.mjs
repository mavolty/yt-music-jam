// Content script machines (M6 bridge, M8 lyrics-scroll, queue-drag) and
// M7's self-updater UI half (update-ui, updater forgetFolder): B90-B99.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import vm from 'node:vm';
import { join } from 'node:path';
import { EXT, loadModule, loadScript, MACHINE_HOOK } from '../sim/core.mjs';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 40);

// ---------- harness helpers ----------

function makeBridgeHarness({ startNow = 10000, connectImpl, runtimeId = 'ext-id' } = {}) {
  let now = startNow;
  let seq = 0;
  const timers = new Map(); // id -> { at, fn }
  const log = [];
  const received = [];
  const portHistory = [];

  const chrome = {
    runtime: {
      id: runtimeId,
      connect(info) {
        return connectImpl(info, { now, portHistory });
      }
    }
  };
  const ctx = vm.createContext({
    chrome,
    Date: { now: () => now },
    setTimeout(fn, ms = 0) {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    console: { log() {}, warn() {}, error() {}, debug() {} }
  });
  ctx.globalThis = ctx;
  ctx[MACHINE_HOOK] = rec => log.push({ ...rec, at: now });
  loadScript(join(EXT, 'machine.js'), ctx);
  loadScript(join(EXT, 'bridge.js'), ctx);

  const bridge = ctx.ytmJamBridge({
    name: 'ytm-jam',
    onMessage: m => received.push(m),
    onPort: p => portHistory.push({ at: now, port: p })
  });

  function advance(ms) {
    const end = now + ms;
    while (true) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, t] of timers) {
        if (t.at <= end && t.at < nextAt) { nextAt = t.at; nextId = id; }
      }
      if (nextId === null) break;
      const t = timers.get(nextId);
      timers.delete(nextId);
      now = t.at;
      t.fn();
    }
    now = end;
  }

  return {
    bridge, chrome, log, received, portHistory, timers,
    get now() { return now; },
    setNow(t) { now = t; },
    advance
  };
}

function makeFakePort({ throwOnPost = () => false, name = 'ytm-jam' } = {}) {
  const msgFns = [];
  const discFns = [];
  const sent = [];
  let disconnected = false;
  return {
    name,
    sent,
    get disconnected() { return disconnected; },
    onMessage: { addListener: fn => msgFns.push(fn) },
    onDisconnect: { addListener: fn => discFns.push(fn) },
    postMessage(msg) {
      if (disconnected || throwOnPost(msg, sent.length)) throw new Error('Attempting to use a disconnected port object');
      sent.push(msg);
    },
    disconnect() { disconnected = true; },
    emitMessage(msg) { for (const fn of [...msgFns]) fn(msg); },
    emitDisconnect() { disconnected = true; for (const fn of [...discFns]) fn(); }
  };
}

function makeLyricsHarness({ startNow = 1000, holdMs = 4000 } = {}) {
  let now = startNow;
  let rafSeq = 0;
  const rafs = new Map();
  const log = [];
  const centers = [];
  const actives = [];

  const ctx = vm.createContext({
    Date: { now: () => now },
    console: { log() {}, warn() {}, error() {}, debug() {} }
  });
  ctx.globalThis = ctx;
  ctx[MACHINE_HOOK] = rec => log.push({ ...rec, at: now });
  loadScript(join(EXT, 'machine.js'), ctx);
  loadScript(join(EXT, 'lyrics-scroll.js'), ctx);

  let visible = false;
  let lines = [];
  let currentTime = 0;
  let adShowing = false;
  let shift = 0;

  const scroll = ctx.ytmJamLyricsScroll({
    canRun: () => visible && lines.length > 0,
    readIndex: () => {
      if (!lines.length || adShowing || !Number.isFinite(currentTime)) return null;
      return ctx.ytmJamLyricsScroll.findActiveLine(lines, currentTime - shift);
    },
    onActive: idx => actives.push({ at: now, idx }),
    onCenter: (idx, smooth) => centers.push({ at: now, idx, smooth }),
    requestFrame: fn => { const id = ++rafSeq; rafs.set(id, fn); return id; },
    cancelFrame: id => { rafs.delete(id); },
    now: () => now,
    holdMs
  });

  function frame(dt = 16) {
    now += dt;
    const pending = [...rafs.entries()];
    rafs.clear();
    for (const [, fn] of pending) fn();
  }

  return {
    scroll, log, centers, actives, rafs,
    get now() { return now; },
    advance(dt) { now += dt; },
    frame,
    setVisible(v) { visible = v; scroll.sync(); },
    setLines(l) { lines = l; },
    setTime(t) { currentTime = t; },
    setAd(a) { adShowing = a; },
    setShift(s) { shift = s; scroll.refresh(); }
  };
}

async function loadUpdateUiModule(log) {
  const ctx = vm.createContext({
    Promise, Error, Boolean, Object, Array, String, Number, JSON,
    console: { log() {}, warn() {}, error() {}, debug() {} }
  });
  ctx.globalThis = ctx;
  ctx[MACHINE_HOOK] = rec => log.push(rec);
  const mod = await loadModule(join(EXT, 'update-ui.js'), ctx);
  return mod.namespace;
}

// ---------- M6: bridge.js (B90-B93) ----------

test('B90 outbox messages keep their original timestamp across failed flushes and expire at 10 s', () => {
  const arb = fc.record({
    // Backoff is [200, 400, 800, 2000, ...]: >= 7 failed flushes cross 10 s total
    // while every gap between consecutive failed flushes stays <= 2 s.
    fails: fc.integer({ min: 1, max: 10 }),
    msgCount: fc.integer({ min: 1, max: 5 }),
    failOnIndex: fc.integer({ min: 0, max: 2 })
  });
  fc.assert(fc.property(arb, ({ fails, msgCount, failOnIndex }) => {
    const ports = [];
    let attempt = 0;
    const h = makeBridgeHarness({
      startNow: 10000,
      connectImpl(_info, { now }) {
        attempt++;
        const shouldFailFlush = attempt >= 2 && attempt <= 1 + fails;
        const failAt = attempt === 2 ? Math.min(failOnIndex, msgCount - 1) : 0;
        let intentSeen = 0;
        const p = makeFakePort({
          throwOnPost(msg) {
            if (!shouldFailFlush || msg.type !== 'intent') return false;
            return intentSeen++ >= failAt;
          }
        });
        p.connectedAt = now;
        ports.push(p);
        return p;
      }
    });
    ports[0].emitDisconnect();
    const sentAt = h.now;
    for (let i = 0; i < msgCount; i++) h.bridge.post({ type: 'intent', seq: i });

    h.advance(30000);
    assert.equal(h.bridge.state, 'connected', 'bridge eventually reconnected cleanly');

    // Safety: no intent may ever be delivered at or past sentAt + 10 s,
    // even when failed flushes occurred within the last 2 s.
    const delivered = [];
    for (const p of ports) {
      for (const m of p.sent) {
        if (m.type !== 'intent') continue;
        assert.ok(p.connectedAt - sentAt < 10000, `expired intent delivered at +${p.connectedAt - sentAt}ms`);
        delivered.push(m.seq);
      }
    }
    // Liveness: if the clean reconnect landed before 10 s, every intent arrived in order.
    const lastPort = ports[ports.length - 1];
    if (lastPort.connectedAt - sentAt < 10000) {
      assert.deepEqual(delivered, Array.from({ length: msgCount }, (_, i) => i));
    }
    assert.deepEqual(h.log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});

test('B91 connect or hello throwing recovers on transient failure and stops cleanly on invalidation', async () => {
  const arb = fc.record({
    connectFails: fc.integer({ min: 0, max: 3 }),
    helloFails: fc.integer({ min: 0, max: 3 }),
    endWith: fc.constantFrom('recover', 'invalidate-connect', 'invalidate-hello', 'invalidate-id-gone')
  });
  fc.assert(fc.property(arb, ({ connectFails, helloFails, endWith }) => {
    let connects = 0;
    let cfLeft = connectFails;
    let hfLeft = helloFails;
    const ports = [];
    const h = makeBridgeHarness({
      startNow: 1000,
      connectImpl() {
        connects++;
        if (cfLeft > 0) {
          cfLeft--;
          throw new Error('Receiving end does not exist');
        }
        if (hfLeft > 0) {
          hfLeft--;
          const p = makeFakePort({ throwOnPost: m => m.type === 'hello' });
          ports.push(p);
          return p;
        }
        if (endWith === 'invalidate-connect') {
          throw new Error('Extension context invalidated.');
        }
        if (endWith === 'invalidate-hello') {
          const p = makeFakePort({
            throwOnPost(m) {
              if (m.type === 'hello') throw new Error('Extension context invalidated.');
              return false;
            }
          });
          ports.push(p);
          return p;
        }
        const p = makeFakePort();
        ports.push(p);
        return p;
      }
    });

    h.bridge.post({ type: 'intent', kind: 'play' });
    if (endWith === 'invalidate-id-gone') {
      if (h.bridge.state === 'connected') ports[ports.length - 1].emitDisconnect();
      h.chrome.runtime.id = undefined;
    }
    h.advance(15000);

    if (endWith === 'recover') {
      assert.equal(h.bridge.state, 'connected');
      const livePort = ports[ports.length - 1];
      assert.ok(livePort.sent.some(m => m.type === 'hello'), 'sent hello on recovery');
      // If total backoff stayed under 10 s, intent was flushed; either way new posts work.
      assert.equal(h.bridge.post({ type: 'intent', kind: 'pause' }), true);
    } else {
      assert.equal(h.bridge.state, 'invalidated');
      const connectsAtInvalid = connects;
      h.advance(60000);
      assert.equal(connects, connectsAtInvalid, 'no reconnect attempts after invalidation');
      assert.equal(h.bridge.post({ type: 'intent', kind: 'pause' }), false);
      assert.equal(h.bridge.outboxSize, 0);
    }
    assert.deepEqual(h.log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });

  // Also verify context invalidation inside the full simulator world.
  const j = await jam({ seed: 91, peers: 2 });
  const guest = j.guests[0];
  guest.tab.content.chrome.runtime.id = undefined;
  j.world.freezeWorker(guest);
  await j.world.run(5000);
  assert.equal(guest.contentBridge.state, 'invalidated');
  assert.deepEqual(j.errors(), []);
});

test('B92 at the 50-message outbox cap the oldest message is evicted so the newest press survives', () => {
  const arb = fc.record({
    expiredBefore: fc.integer({ min: 0, max: 30 }),
    burst: fc.integer({ min: 51, max: 110 })
  });
  fc.assert(fc.property(arb, ({ expiredBefore, burst }) => {
    const ports = [];
    const h = makeBridgeHarness({
      startNow: 1000,
      connectImpl() {
        const p = makeFakePort();
        ports.push(p);
        return p;
      }
    });
    ports[0].emitDisconnect();
    // Queue some messages that will expire before the burst.
    for (let i = 0; i < expiredBefore; i++) h.bridge.post({ type: 'intent', seq: -1 - i });
    h.setNow(h.now + 10500);
    // Keep timers paused during burst by just posting while disconnected.
    for (let i = 0; i < burst; i++) h.bridge.post({ type: 'intent', seq: i });
    assert.equal(h.bridge.outboxSize, 50);
    // Reconnect and flush.
    h.advance(500);
    const delivered = ports[ports.length - 1].sent.filter(m => m.type === 'intent').map(m => m.seq);
    assert.equal(delivered.length, 50);
    assert.deepEqual(delivered, Array.from({ length: 50 }, (_, i) => burst - 50 + i), 'last 50 messages kept in order');
    assert.ok(delivered.includes(burst - 1), 'newest press survived');
    assert.deepEqual(h.log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});

test('B93 a stale port onDisconnect or onMessage never clobbers a newer live port', () => {
  const arb = fc.record({
    extraMessages: fc.integer({ min: 1, max: 5 }),
    staleMsgAfter: fc.boolean()
  });
  fc.assert(fc.property(arb, ({ extraMessages, staleMsgAfter }) => {
    const ports = [];
    let failNextPost = false;
    const h = makeBridgeHarness({
      startNow: 1000,
      connectImpl() {
        const p = makeFakePort({ throwOnPost: () => failNextPost });
        ports.push(p);
        return p;
      }
    });
    const p1 = ports[0];
    p1.emitMessage({ type: 'jam', jam: { status: 'live' } });
    // Simulate p1 dying silently on postMessage BEFORE its onDisconnect fires.
    failNextPost = true;
    assert.equal(h.bridge.post({ type: 'intent', kind: 'play' }), false);
    assert.equal(h.bridge.state, 'waiting');
    failNextPost = false;
    // Reconnect establishes p2 before p1's late onDisconnect arrives.
    h.advance(300);
    assert.equal(h.bridge.state, 'connected');
    const p2 = ports[1];
    assert.notEqual(p2, p1);
    const receivedBefore = h.received.length;

    // Now p1's stale events arrive late.
    if (staleMsgAfter) p1.emitMessage({ type: 'jam', jam: { status: 'stale' } });
    p1.emitDisconnect();

    assert.equal(h.bridge.state, 'connected', 'p2 must stay connected');
    assert.equal(h.bridge.port, p2, 'p2 must remain the active port');
    assert.equal(h.received.length, receivedBefore, 'stale p1 message ignored');
    assert.equal(h.timers.size, 0, 'no duplicate reconnect timer scheduled');
    for (let i = 0; i < extraMessages; i++) {
      assert.equal(h.bridge.post({ type: 'intent', seq: i }), true, 'posts continue on p2');
    }
    assert.equal(p2.sent.filter(m => m.type === 'intent' && m.seq != null).length, extraMessages);
    assert.deepEqual(h.log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});

// ---------- M8: lyrics-scroll.js (B94-B95) ----------

test('B94 returning to the Lyrics tab centers at most once, and manual scroll holds for 4 s then recenters once', () => {
  const arb = fc.record({
    lineTimes: fc.array(fc.integer({ min: 0, max: 300 }), { minLength: 3, maxLength: 15 })
      .map(ts => [...new Set(ts)].sort((a, b) => a - b))
      .filter(ts => ts.length >= 2),
    tStart: fc.integer({ min: 0, max: 310 }),
    tReturn: fc.integer({ min: 0, max: 310 }),
    awayMs: fc.integer({ min: 100, max: 9000 }),
    scrollBeforeHide: fc.boolean()
  });
  fc.assert(fc.property(arb, ({ lineTimes, tStart, tReturn, awayMs, scrollBeforeHide }) => {
    const h = makeLyricsHarness({ startNow: 1000, holdMs: 4000 });
    h.setLines(lineTimes.map((t, i) => ({ t, text: `line ${i}` })));
    h.setTime(tStart);
    h.setVisible(true);

    // Initial open centers at most once (instant), and next frame on same line does not scroll again.
    assert.ok(h.centers.length <= 1, `initial open scrolled ${h.centers.length} times`);
    const afterOpen = h.centers.length;
    h.frame(16);
    assert.equal(h.centers.length, afterOpen, 'steady frame must not scroll again');

    // Manual scroll hold: during [t, t + 4000) NO scrolling occurs even as lines change.
    h.scroll.userScroll();
    assert.equal(h.scroll.state, 'held');
    const holdStart = h.now;
    const beforeHoldCenters = h.centers.length;
    h.setTime(lineTimes[lineTimes.length - 1] + 1);
    for (let elapsed = 500; elapsed < 4000; elapsed += 500) {
      h.frame(500);
      assert.equal(h.scroll.state, 'held');
      assert.equal(h.centers.length, beforeHoldCenters, `scrolled during manual hold at +${h.now - holdStart}ms`);
    }
    // Past 4000 ms: resumes and centers ONCE smoothly; next frame does NOT scroll again.
    h.frame(600);
    assert.equal(h.scroll.state, 'following');
    assert.equal(h.centers.length, beforeHoldCenters + 1, 'must recenter once when hold expires');
    assert.equal(h.centers[h.centers.length - 1].smooth, true);
    h.frame(16);
    assert.equal(h.centers.length, beforeHoldCenters + 1, 'must not double-scroll on frame after resume');

    // Tab switch away (optionally during a manual hold) and return:
    if (scrollBeforeHide) h.scroll.userScroll();
    h.setVisible(false);
    assert.equal(h.scroll.state, 'stopped');
    h.advance(awayMs);
    h.setTime(tReturn);
    const beforeReturn = h.centers.length;
    h.setVisible(true);
    const returnScrolls = h.centers.slice(beforeReturn);
    const expectedIdx = lineTimes.reduce((acc, t, i) => (t <= tReturn ? i : acc), -1);
    assert.equal(returnScrolls.length, expectedIdx >= 0 ? 1 : 0, `tab return scrolled ${returnScrolls.length} times (expected ${expectedIdx >= 0 ? 1 : 0})`);
    if (expectedIdx >= 0) assert.equal(returnScrolls[0].smooth, false);
    // Next RAF frame on the same line MUST NOT scroll a second time.
    h.frame(16);
    assert.equal(h.centers.length, beforeReturn + returnScrolls.length, 'double scroll on frame 1 after tab return');
    assert.deepEqual(h.log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});

test('B95 RAF loop lives strictly inside lyrics-scroll state with zero leaks across random actions', () => {
  const actionArb = fc.oneof(
    fc.record({ t: fc.constant('visible'), v: fc.boolean() }),
    fc.record({ t: fc.constant('lyrics'), kind: fc.constantFrom('synced', 'plain', 'empty') }),
    fc.record({ t: fc.constant('userScroll') }),
    fc.record({ t: fc.constant('frame'), dt: fc.integer({ min: 16, max: 2500 }) }),
    fc.record({ t: fc.constant('time'), s: fc.integer({ min: 0, max: 120 }) }),
    fc.record({ t: fc.constant('shift'), d: fc.constantFrom(-0.25, 0, 0.25) }),
    fc.record({ t: fc.constant('ad'), on: fc.boolean() }),
    fc.record({ t: fc.constant('stop') })
  );
  fc.assert(fc.property(fc.array(actionArb, { minLength: 5, maxLength: 60 }), actions => {
    const h = makeLyricsHarness({ startNow: 1000, holdMs: 4000 });
    let isVis = false;
    let isSynced = false;
    for (const a of actions) {
      if (a.t === 'visible') { isVis = a.v; h.setVisible(a.v); }
      else if (a.t === 'lyrics') {
        h.scroll.reset();
        isSynced = a.kind === 'synced';
        h.setLines(isSynced ? [{ t: 0, text: 'a' }, { t: 20, text: 'b' }, { t: 50, text: 'c' }] : []);
        if (isSynced) h.scroll.refresh();
      }
      else if (a.t === 'userScroll') h.scroll.userScroll();
      else if (a.t === 'frame') h.frame(a.dt);
      else if (a.t === 'time') h.setTime(a.s);
      else if (a.t === 'shift') h.setShift(a.d);
      else if (a.t === 'ad') h.setAd(a.on);
      else if (a.t === 'stop') h.scroll.stop();

      // Core RAF invariant: exactly 1 pending RAF iff running, 0 iff stopped.
      const running = h.scroll.state !== 'stopped';
      assert.equal(h.rafs.size, running ? 1 : 0, `after ${JSON.stringify(a)}: state=${h.scroll.state} rafs=${h.rafs.size}`);
      if (!running) {
        assert.equal(h.scroll.data.raf, undefined);
        assert.equal(h.scroll.data.until, undefined);
      } else {
        assert.ok(h.rafs.has(h.scroll.data.raf), 'state.data.raf matches the live pending frame');
      }
      if (a.t === 'visible' || a.t === 'lyrics' || a.t === 'shift') {
        assert.equal(running, isVis && isSynced, 'running iff visible and synced');
      }
    }
    assert.deepEqual(h.log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});

// ---------- M7 UI half: update-ui.js & updater.js (B96-B98) ----------

test('B96 update-ui copy (first vs again) never diverges from needPick across failures and retries', async () => {
  const stepArb = fc.constantFrom('perm-denied', 'picker-abort', 'wrong-folder', 'download-fail', 'write-fail', 'copy-not-loaded', 'succeed');
  const caseArb = fc.record({
    hasSaved: fc.boolean(),
    jamStatus: fc.constantFrom('idle', 'live', 'reconnecting', 'ended'),
    jamRole: fc.constantFrom('host', 'guest'),
    steps: fc.array(stepArb, { minLength: 1, maxLength: 6 })
  });
  await fc.assert(fc.asyncProperty(caseArb, async ({ hasSaved, jamStatus, jamRole, steps }) => {
    const log = [];
    const { createUpdateUi } = await loadUpdateUiModule(log);
    const renders = [];
    let saved = hasSaved ? { name: 'ext-saved' } : null;
    let stepIndex = 0;

    const currentStep = () => steps[Math.min(stepIndex, steps.length - 1)];
    const makeHandle = name => ({
      name,
      async queryPermission() { return currentStep() === 'perm-denied' ? 'prompt' : 'granted'; },
      async requestPermission() { return currentStep() === 'perm-denied' ? 'denied' : 'granted'; }
    });
    if (saved) saved = makeHandle('ext-saved');

    const ui = createUpdateUi({
      checkForUpdate: async () => ({ state: 'available', changed: [{ name: 'content.js', sha: 'a', url: 'u' }] }),
      savedFolder: async () => saved,
      saveFolder: async dir => { saved = dir; },
      forgetFolder: async () => { saved = null; },
      pickDirectory: async () => {
        if (currentStep() === 'picker-abort') throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
        return makeHandle('ext-picked');
      },
      isThisExtension: async () => currentStep() !== 'wrong-folder',
      downloadChanged: async () => {
        if (currentStep() === 'download-fail') throw new Error('network down');
        return [{ name: 'content.js', bytes: new Uint8Array([1]) }];
      },
      writeFiles: async () => {
        if (currentStep() === 'write-fail') throw new Error('disk full');
      },
      landed: async () => currentStep() !== 'copy-not-loaded',
      getJamStatus: async () => ({ status: jamStatus, role: jamRole, code: 'ABCDEF' }),
      reloadAfterUpdate: async () => {},
      onRender: (view, state, data) => renders.push({ view, state, data: { ...data } })
    });

    await ui.show();
    assert.equal(ui.state, 'ready');
    assert.equal(ui.view.firstHidden, hasSaved);
    assert.equal(ui.view.againHidden, !hasSaved);

    for (let i = 0; i < steps.length; i++) {
      stepIndex = i;
      if (ui.state === 'restarting') break;
      const step = steps[i];
      const wasNeedPick = ui.data.needPick;
      const willUseSaved = !wasNeedPick && Boolean(saved);
      const expectSucceed = step === 'succeed'
        || (step === 'perm-denied' && !willUseSaved)
        || (step === 'picker-abort' && willUseSaved);
      await ui.start();
      if (expectSucceed) {
        assert.equal(ui.state, 'restarting');
      } else {
        assert.equal(ui.state, 'failed');
        // Check exact needPick expectations after each failure mode:
        if (step === 'perm-denied' && willUseSaved) {
          assert.equal(ui.data.needPick, true);
          assert.equal(ui.view.firstHidden, false, 'perm-denied must show first-time pick instructions');
          assert.equal(ui.view.againHidden, true);
        }
        if (step === 'picker-abort' && !willUseSaved) {
          assert.equal(ui.data.needPick, true);
          assert.equal(ui.view.firstHidden, false, 'picker-abort must show first-time pick instructions');
          assert.equal(ui.view.againHidden, true);
        }
        if (step === 'wrong-folder' || step === 'copy-not-loaded') {
          assert.equal(ui.data.needPick, true);
          assert.equal(ui.view.firstHidden, false, `${step} must show first-time pick instructions`);
          assert.equal(ui.view.againHidden, true);
        }
        if (step === 'download-fail' || step === 'write-fail') {
          assert.equal(ui.data.needPick, false, 'folder was already saved before download/write failure');
          assert.equal(ui.view.firstHidden, true);
          assert.equal(ui.view.againHidden, false);
        }
      }
    }

    // Invariant across EVERY render: whenever an update is present, first/again
    // visibility is strictly the inverse of each other and matches needPick.
    for (const r of renders) {
      if (['ready', 'picking', 'downloading', 'installing', 'verifying', 'restarting', 'failed'].includes(r.state)) {
        assert.equal(r.view.firstHidden, !r.data.needPick, `state=${r.state} needPick=${r.data.needPick}`);
        assert.equal(r.view.againHidden, Boolean(r.data.needPick), `state=${r.state} needPick=${r.data.needPick}`);
        assert.equal(r.view.goDisabled, r.state !== 'ready' && r.state !== 'failed');
      }
    }
    assert.deepEqual(log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});

test('B97 update-ui blocks concurrent installs and ignores clicks outside ready/failed', async () => {
  const caseArb = fc.record({
    outcome: fc.constantFrom('current', 'checkFail', 'available'),
    extraClicks: fc.integer({ min: 1, max: 6 }),
    reloadRejects: fc.boolean()
  });
  await fc.assert(fc.asyncProperty(caseArb, async ({ outcome, extraClicks, reloadRejects }) => {
    const log = [];
    const { createUpdateUi } = await loadUpdateUiModule(log);
    let writeCount = 0;
    let releaseCheck;
    const checkPending = new Promise(r => { releaseCheck = r; });
    let releaseDownload;
    const downloadPending = new Promise(r => { releaseDownload = r; });

    const dir = {
      name: 'ext',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted'
    };

    const ui = createUpdateUi({
      checkForUpdate: async () => {
        await checkPending;
        if (outcome === 'checkFail') throw new Error('offline');
        if (outcome === 'current') return { state: 'current', changed: [] };
        return { state: 'available', changed: [{ name: 'a.js', sha: '1', url: 'u' }] };
      },
      savedFolder: async () => dir,
      saveFolder: async () => {},
      forgetFolder: async () => {},
      pickDirectory: async () => dir,
      isThisExtension: async () => true,
      downloadChanged: async () => {
        await downloadPending;
        return [{ name: 'a.js', bytes: new Uint8Array([1]) }];
      },
      writeFiles: async () => { writeCount++; },
      landed: async () => true,
      getJamStatus: async () => ({ status: 'idle' }),
      reloadAfterUpdate: async () => { if (reloadRejects) throw new Error('Message port closed'); }
    });

    const showP = ui.show();
    // Clicking while still checking must be ignored (no crash on null update).
    await ui.start();
    assert.equal(ui.state, 'checking');
    releaseCheck();
    await showP;

    if (outcome === 'current') {
      assert.equal(ui.state, 'upToDate');
      await ui.start();
      assert.equal(ui.state, 'upToDate');
      assert.equal(writeCount, 0);
    } else if (outcome === 'checkFail') {
      assert.equal(ui.state, 'checkFailed');
      await ui.start();
      assert.equal(ui.state, 'checkFailed');
      assert.equal(writeCount, 0);
    } else {
      assert.equal(ui.state, 'ready');
      // Fire a storm of concurrent clicks!
      const clicks = [ui.start()];
      for (let i = 0; i < extraClicks; i++) clicks.push(ui.start());
      releaseDownload();
      await Promise.all(clicks);
      assert.equal(ui.state, 'restarting');
      assert.equal(writeCount, 1, `concurrent clicks ran writeFiles ${writeCount} times`);
      // Clicking again after restarting is a no-op.
      await ui.start();
      assert.equal(ui.state, 'restarting');
      assert.equal(writeCount, 1);
    }
    assert.deepEqual(log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});

test('B98 forgetFolder awaits its IndexedDB transaction commit and rejects on error or abort', async () => {
  const arb = fc.record({
    outcome: fc.constantFrom('complete', 'error', 'abort'),
    ticksBeforeFinish: fc.integer({ min: 1, max: 4 })
  });
  await fc.assert(fc.asyncProperty(arb, async ({ outcome, ticksBeforeFinish }) => {
    const deleted = [];
    let activeTx = null;
    const fakeIdb = {
      open() {
        const req = {};
        queueMicrotask(() => {
          req.result = {
            transaction(storeName, mode) {
              assert.equal(storeName, 'handles');
              assert.equal(mode, 'readwrite');
              const tx = {
                error: new Error(`idb ${outcome}`),
                objectStore(name) {
                  assert.equal(name, 'handles');
                  return { delete(key) { deleted.push(key); } };
                }
              };
              activeTx = tx;
              return tx;
            }
          };
          req.onsuccess?.();
        });
        return req;
      }
    };

    const ctx = vm.createContext({
      indexedDB: fakeIdb,
      Promise, Error, Uint8Array, TextEncoder, Array, Object, String, Number,
      console: { log() {}, warn() {}, error() {}, debug() {} }
    });
    ctx.globalThis = ctx;
    const mod = await loadModule(join(EXT, 'updater.js'), ctx);

    let settled = false;
    let rejected = null;
    const p = mod.namespace.forgetFolder().then(
      () => { settled = true; },
      err => { settled = true; rejected = err; }
    );

    // Wait several microtask turns before completing the transaction:
    // forgetFolder() MUST NOT resolve early.
    for (let i = 0; i < ticksBeforeFinish; i++) await new Promise(r => setImmediate(r));
    assert.ok(activeTx, 'IDB transaction opened');
    assert.deepEqual(deleted, ['extension']);
    assert.equal(settled, false, 'forgetFolder resolved before IDB transaction completed');

    if (outcome === 'complete') activeTx.oncomplete?.();
    else if (outcome === 'error') activeTx.onerror?.();
    else activeTx.onabort?.();

    await p;
    assert.equal(settled, true);
    if (outcome === 'complete') assert.equal(rejected, null);
    else assert.ok(rejected instanceof Error, `expected rejection on ${outcome}`);
  }), { numRuns: RUNS });
});

// ---------- Bonus: queue-drag.js (B99) ----------

test('B99 queue-drag transitions obey threshold, pointer ownership, cancel, and canMove invariants', () => {
  const gestureArb = fc.record({
    id: fc.constantFrom('a', 'b', 'c'),
    pid: fc.integer({ min: 1, max: 3 }),
    y: fc.integer({ min: 0, max: 200 }),
    primary: fc.constantFrom(true, true, true, true, false),
    button: fc.constantFrom(0, 0, 0, 0, 2),
    onButton: fc.constantFrom(false, false, false, false, true),
    captureOk: fc.constantFrom(true, true, true, true, false),
    moves: fc.array(fc.record({
      samePid: fc.constantFrom(true, true, true, false),
      dy: fc.oneof(fc.integer({ min: -3, max: 3 }), fc.integer({ min: -40, max: 40 })),
      before: fc.constantFrom('a', 'b', 'c', null)
    }), { minLength: 0, maxLength: 5 }),
    canMoveAtStart: fc.constantFrom(true, true, true, false),
    canMoveAtEnd: fc.constantFrom(true, true, true, false),
    cancelled: fc.boolean()
  });
  fc.assert(fc.property(fc.array(gestureArb, { minLength: 2, maxLength: 10 }), gestures => {
    const log = [];
    const moves = [];
    let movable = true;
    const ctx = vm.createContext({ Math, Boolean, Object });
    ctx.globalThis = ctx;
    ctx[MACHINE_HOOK] = rec => log.push(rec);
    loadScript(join(EXT, 'machine.js'), ctx);
    loadScript(join(EXT, 'queue-drag.js'), ctx);

    const drag = ctx.ytmJamQueueDrag({
      canMove: () => movable,
      onMove: (id, before) => moves.push({ id, before })
    });

    for (const g of gestures) {
      movable = g.canMoveAtStart;
      const shouldStart = g.primary && g.button === 0 && !g.onButton && movable && g.captureOk;
      const ok = drag.press({ id: g.id, pointerId: g.pid, startY: g.y, isPrimary: g.primary, button: g.button, onButton: g.onButton, capture: () => g.captureOk });
      assert.equal(ok, shouldStart);
      if (!shouldStart) {
        assert.equal(drag.state, 'idle');
        continue;
      }
      assert.equal(drag.state, 'pressed');
      let everFar = false;
      let lastBefore = undefined;
      for (const mv of g.moves) {
        const pid = mv.samePid ? g.pid : g.pid + 10;
        const moved = drag.move({ pointerId: pid, clientY: g.y + mv.dy, findBefore: () => mv.before });
        if (!mv.samePid) {
          assert.equal(moved, false);
        } else if (!everFar && Math.abs(mv.dy) < 4) {
          assert.equal(moved, false);
          assert.equal(drag.state, 'pressed');
        } else {
          everFar = true;
          lastBefore = mv.before;
          assert.equal(moved, true);
          assert.equal(drag.state, 'dragging');
        }
      }
      // Wrong pointer end must be ignored.
      assert.equal(drag.end({ pointerId: g.pid + 10, cancelled: true }), null);
      movable = g.canMoveAtEnd;
      const beforeMoves = moves.length;
      const res = drag.end({ pointerId: g.pid, cancelled: g.cancelled });
      const expectCommit = everFar && !g.cancelled && lastBefore !== undefined && movable;
      assert.equal(res.committed, expectCommit);
      assert.equal(moves.length, beforeMoves + (expectCommit ? 1 : 0));
      if (expectCommit) assert.deepEqual(moves[moves.length - 1], { id: g.id, before: lastBefore });
      assert.equal(drag.state, 'idle');
    }
    assert.deepEqual(log.filter(e => e.kind === 'refused'), []);
  }), { numRuns: RUNS });
});
