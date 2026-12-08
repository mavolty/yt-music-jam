// The explicit state machines (extension/machine.js), checked as designs and
// as they run. A machine reports its table when it is made; these properties
// hold for every machine in the extension and the relay, present and future:
//   * well-formed: every state can be reached from the initial one, and from
//     every state the machine can get back to rest (its initial state, or a
//     terminal state with no events), so nothing can wedge it;
//   * nothing undesigned happens: in random Jams no machine is ever sent an
//     event its state does not list (the monitor's illegal-transition rule);
//   * every designed transition happens: across random Jams each edge of
//     each table is taken at least once, or the design has dead edges that
//     no test reaches.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scenarioArb, runScenario } from '../sim/scenario.mjs';
import { jam } from '../sim/jam.mjs';
import { EXT, loadModule, loadScript, MACHINE_HOOK } from '../sim/core.mjs';

const RUNS = Number(process.env.MACHINE_RUNS || 60);
// A fixed seed, so the "every designed transition is taken" check does not
// flap when one rare edge misses a random draw; FC_SEED overrides it.
const FC_SEED = Number(process.env.FC_SEED || 0x5eed);
// LRCLIB answers in these Jams, so the lyrics machine's cached-answer paths
// (and every other machine's happy paths) are exercised at all.
const lrclibOk = url => (!url.startsWith('https://lrclib.net/') ? null : { ok: true, status: 200, json: async () => [{ id: 1, trackName: 'x', artistName: 'y', duration: 9999, plainLyrics: 'hello', instrumental: false }] });

function reach(table, from) {
  const seen = new Set([from]);
  const stack = [from];
  while (stack.length) for (const to of Object.values(table[stack.pop()])) if (!seen.has(to)) { seen.add(to); stack.push(to); }
  return seen;
}

export function wellFormed({ name, initial, table }) {
  const problems = [];
  const states = Object.keys(table);
  const fromStart = reach(table, initial);
  for (const s of states) if (!fromStart.has(s)) problems.push(`${name}: ${s} cannot be reached from ${initial}`);
  const rest = new Set([initial, ...states.filter(s => !Object.keys(table[s]).length)]);
  for (const s of states) if (![...reach(table, s)].some(r => rest.has(r))) problems.push(`${name}: from ${s} it never gets back to rest`);
  return problems;
}

// Every machine the code defines, and every transition random Jams take.
const defined = new Map(); // name -> { name, initial, table }
const taken = new Map(); // name -> Set("from|event")

test('M1 in random Jams no machine takes a transition nobody designed', async () => {
  await fc.assert(fc.asyncProperty(scenarioArb({ maxPeers: 5, maxSteps: 20 }), async spec => {
    const r = await runScenario(spec, { fetchImpl: lrclibOk });
    for (const rec of r.world.machineLog) {
      if (rec.kind === 'define') defined.set(rec.name, rec);
      if (rec.kind === 'move') {
        if (!taken.has(rec.name)) taken.set(rec.name, new Set());
        taken.get(rec.name).add(`${rec.from}|${rec.event}`);
      }
    }
    const illegal = r.violations.filter(v => v.rule === 'illegal-transition').map(v => v.detail);
    assert.deepEqual(illegal, []);
  }), { numRuns: RUNS, seed: FC_SEED });
});

// The narrow windows - timers, mid-fetch redirects, reconnect handshakes -
// are driven once, deterministically, so M3 does not depend on random draws
// landing inside them.
test('M1b the service worker machines are driven through their narrow windows', async () => {
  const spec = {
    seed: 77, n: 3, hostAutoplay: false, strict: false,
    peers: Array.from({ length: 8 }, () => ({ variant: 'classic', cueChance: 0, stallRate: 0, hidden: false, apiFail: 0 })),
    steps: [
      { a: { t: 'click', p: 0, name: 'play' }, wait: 800 }, // the Jam starts paused
      { a: { t: 'lyricsdance', p: 2, leave: true }, wait: 1500 }, // clears: a leave in each busy state
      { a: { t: 'lyricsdance', p: 1, leave: false }, wait: 1500 }, // recalls, finds
      { a: { t: 'endwait', p: 0, how: 'reload' }, wait: 1500 },
      { a: { t: 'click', p: 1, name: 'play' }, wait: 800 }, // a write during the end wait
      { a: { t: 'endwait', p: 0, how: 'leave' }, wait: 1500 },
      { a: { t: 'rebegin', p: 1 }, wait: 1200 },
      { a: { t: 'joinleave', p: 2 }, wait: 1200 },
      { a: { t: 'joindrop', p: 1 }, wait: 1200 },
      { a: { t: 'updatecheck', p: 1 }, wait: 1500 },
      { a: { t: 'silentwait', p: 1 }, wait: 1500 }
    ]
  };
  const r = await runScenario(spec, { fetchImpl: lrclibOk, settleMs: 5000 });
  for (const rec of r.world.machineLog) if (rec.kind === 'define') defined.set(rec.name, rec);
  for (const rec of r.world.machineLog) if (rec.kind === 'move') {
    if (!taken.has(rec.name)) taken.set(rec.name, new Set());
    taken.get(rec.name).add(`${rec.from}|${rec.event}`);
  }
  const illegal = r.violations.filter(v => v.rule === 'illegal-transition').map(v => v.detail);
  assert.deepEqual(illegal, []);

  // Narrow windows introduced by review fixes: tab replaced while lyrics is
  // asking (asking --miss-->) and host end arriving while room is hostAway.
  const j = await jam({ seed: 78, peers: 2, fetchImpl: lrclibOk });
  const id = j.world.songs.songs[6].videoId;
  j.world.pick(j.guests[0], id);
  await j.world.until(() => j.guests[0].panel.lyrics?.videoId === id && j.guests[0].panel.lyrics.status === 'loading', 5000);
  await j.world.run(50);
  j.world.openTab(j.guests[0], { videoId: id });
  await j.world.run(1500);
  const roomId = j.world.stored(j.host).session.roomId;
  j.world.relay.rooms.get(roomId).storage.set('hostGoneAt', j.world.sim.now - 1000);
  j.world.relay.redeploy(roomId);
  await j.world.leave(j.host);
  await j.world.run(1000);
  for (const rec of j.world.machineLog) {
    if (rec.kind === 'define') defined.set(rec.name, rec);
    if (rec.kind === 'move') {
      if (!taken.has(rec.name)) taken.set(rec.name, new Set());
      taken.get(rec.name).add(`${rec.from}|${rec.event}`);
    }
    assert.notEqual(rec.kind, 'refused', `illegal transition: ${JSON.stringify(rec)}`);
  }
});

test('M1c the page follow and scrub machines are driven through their narrow windows', async () => {
  const record = world => {
    for (const rec of world.machineLog) {
      if (rec.kind === 'define') defined.set(rec.name, rec);
      if (rec.kind === 'move') {
        if (!taken.has(rec.name)) taken.set(rec.name, new Set());
        taken.get(rec.name).add(`${rec.from}|${rec.event}`);
      }
      assert.notEqual(rec.kind, 'refused', `illegal transition: ${JSON.stringify(rec)}`);
    }
  };
  const stateOf = (world, owner, name) => {
    for (let i = world.machineLog.length - 1; i >= 0; i--) {
      const r = world.machineLog[i];
      if (r.kind === 'move' && r.owner === owner && r.name === name) return r.to;
    }
    return 'idle';
  };

  // 1. scrub narrow windows + syncing --target/clear--> + seeking --clear--> + barrier --clear-->
  {
    const j = await jam({
      seed: 11, peers: 2,
      tabs: [{ stallRate: 0, navDelay: [20, 20], loadDelay: [20, 20] }, { stallRate: 0, navDelay: [20, 20], loadDelay: [20, 20], seekDelay: [400, 400] }]
    });
    const [host, guest] = j.peers;
    // scrub: dragging --cancel-->, dragging --change-->, settling --down-->, settling --done-->
    const n1 = j.world.scrubDown(guest, 5);
    j.world.scrubCancel(guest, n1);
    const n2 = j.world.scrubDown(guest, 10);
    j.world.scrubChange(guest, n2, 10);
    await j.world.run(500);
    const n3 = j.world.scrubDown(guest, 12);
    j.world.scrubUp(guest, n3);
    await j.world.run(100);
    const n4 = j.world.scrubDown(guest, 14);
    j.world.scrubUp(guest, n4);
    await j.world.run(500);
    // syncing --target-->, syncing --clear-->, scrub dragging --clear-->
    j.world.scrubDown(guest, 5);
    j.world.panelIntent(host, { kind: 'pause' });
    await j.world.run(300);
    j.world.panelIntent(host, { kind: 'play' });
    await j.world.run(300);
    await j.world.leave(guest);
    await j.world.run(200);
    // scrub settling --clear-->
    await j.world.join(guest, j.code);
    await j.world.run(1500);
    const n5 = j.world.scrubDown(guest, 10);
    j.world.scrubUp(guest, n5);
    await j.world.leave(guest);
    await j.world.run(200);
    // barrier --clear-->
    await j.world.join(guest, j.code);
    await j.world.run(1500);
    j.world.pick(host, j.world.songs.songs[3].videoId);
    await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'barrier', 2000);
    await j.world.leave(guest);
    await j.world.run(200);
    // seeking --changed--> and seeking --clear-->
    await j.world.join(guest, j.code);
    await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'playing', 4000);
    await j.world.run(3000);
    guest.tab.context.document.querySelector('video').currentTime = 0;
    assert.ok(await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'seeking', 1000), 'entered seeking');
    guest.tab.api.pauseVideo(); // external pause mid-seek -> seeking --changed-->
    await j.world.run(200);
    assert.ok(await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'playing', 4000), 'resumed playing');
    await j.world.run(2000);
    guest.tab.context.document.querySelector('video').currentTime = 0;
    assert.ok(await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'seeking', 1000), 'entered seeking again');
    await j.world.leave(guest);
    await j.world.run(200);
    record(j.world);
  }

  // 2. loading --retry-->, loading --report-->, reporting --report-->, reporting --expired-->, reporting --clear-->
  {
    const j = await jam({
      seed: 12, peers: 2,
      tabs: [{ stallRate: 0, navDelay: [40, 40] }, { stallRate: 0, navDelay: [40, 40] }]
    });
    const [host, guest] = j.peers;
    // loading --retry--> and loading --report-->
    guest.tab.setOpt('navDelay', [8000, 8000]);
    j.world.pick(host, j.world.songs.songs[4].videoId);
    await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'loading', 1000);
    await j.world.run(6200); // triggers loading --retry-->
    await j.world.run(1600); // past 1500 ms settle guard
    guest.tab.setOpt('navDelay', [40, 40]);
    j.world.pick(guest, j.world.songs.songs[5].videoId);
    await j.world.run(400); // triggers loading --report-->
    // reporting --report--> and reporting --expired-->: the worker stays down
    // past the bridge's 10 s outbox, so the reports are lost and the page
    // gives up on them (REPORT_WAIT) and goes back to the Jam's song.
    await j.world.restartWorker(guest, 13000, {
      ms: 50,
      fn: () => {
        j.world.pick(guest, j.world.songs.songs[6].videoId);
        j.world.sim.after(200, () => j.world.pick(guest, j.world.songs.songs[7].videoId), 'test');
      }
    });
    await j.world.run(1000);
    // reporting --clear-->: guest picks while worker is down, then leaves the
    // moment the worker wakes (between the bridge's 50 ms reconnect polls), so
    // hello pushes target:null while follow is still in reporting.
    await j.world.restartWorker(guest, 360, {
      ms: 50,
      fn: () => {
        j.world.pick(guest, j.world.songs.songs[8].videoId);
        j.world.sim.after(315, () => j.world.popup(guest, { type: 'leave' }), 'test');
      }
    });
    await j.world.run(1000);
    record(j.world);
  }

  // 3. starting --changed-->, blocked --flow/hold/changed-->, holding --retry-->
  {
    const j = await jam({
      seed: 13, peers: 3,
      tabs: [
        { stallRate: 0, autoplayOn: false },
        { stallRate: 0, strictAutoplay: true, navDelay: [40, 40] },
        { stallRate: 0, strictAutoplay: true, navDelay: [40, 40] }
      ]
    });
    const [host, g1, g2] = j.peers;
    // starting --changed-->: pick on g1 before the 4 s block fires
    j.world.pick(host, j.world.songs.songs[2].videoId);
    await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'starting', 2000);
    j.world.pick(g1, j.world.songs.songs[3].videoId);
    await j.world.run(1500);
    // blocked --hold-->: let g2 stay blocked until the song reaches its end
    await j.world.until(() => stateOf(j.world, 'page-C', 'follow') === 'blocked', 6000);
    const dur = j.song(j.play(host).videoId).duration;
    await j.world.run(dur * 1000 + 2000);
    // blocked --changed-->: new song, g2 blocks again, then user picks on g2
    j.world.pick(host, j.world.songs.songs[4].videoId);
    await j.world.until(() => stateOf(j.world, 'page-C', 'follow') === 'blocked', 7000);
    j.world.pick(g2, j.world.songs.songs[5].videoId);
    await j.world.run(1000);
    // blocked --flow-->: fresh blocked tab unblocks by clicking Play
    j.world.reloadTab(g1, { strictAutoplay: true });
    await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'blocked', 7000);
    j.world.click(g1, 'play');
    await j.world.until(() => stateOf(j.world, 'page-B', 'follow') === 'playing', 4000);
    // holding --retry-->: host worker restarts right after reaching song end
    const s5 = j.song(j.play(host).videoId);
    j.world.scrub(host, s5.duration - 0.5);
    await j.world.until(() => stateOf(j.world, 'page-A', 'follow') === 'holding', 3000);
    await j.world.restartWorker(host, 200);
    await j.world.run(7000);
    record(j.world);
  }
});

test('M1d the content and updater UI machines are driven through their narrow windows', async () => {
  const recordHook = rec => {
    if (rec.kind === 'define') defined.set(rec.name, rec);
    if (rec.kind === 'move') {
      if (!taken.has(rec.name)) taken.set(rec.name, new Set());
      taken.get(rec.name).add(`${rec.from}|${rec.event}`);
    }
    assert.notEqual(rec.kind, 'refused', `illegal transition: ${JSON.stringify(rec)}`);
  };

  // 1. bridge: connected --invalidate--> and waiting --invalidate-->
  {
    const j = await jam({ seed: 90, peers: 2 });
    const [host, guest] = j.peers;
    // connected --invalidate-->: runtime invalidated before port disconnects
    guest.tab.content.chrome.runtime.id = undefined;
    j.world.freezeWorker(guest);
    await j.world.run(300);
    // waiting --invalidate-->: worker stops, bridge enters waiting, then runtime invalidates before retry
    j.world.freezeWorker(host);
    await j.world.run(50);
    host.tab.content.chrome.runtime.id = undefined;
    await j.world.run(500);
    for (const rec of j.world.machineLog) recordHook(rec);
  }

  // 2. lyrics-scroll: stopped -> following <-> held -> stopped
  {
    let now = 1000;
    const rafs = new Map();
    let seq = 0;
    const ctx = vm.createContext({ Date: { now: () => now } });
    ctx.globalThis = ctx;
    ctx[MACHINE_HOOK] = recordHook;
    loadScript(join(EXT, 'machine.js'), ctx);
    loadScript(join(EXT, 'lyrics-scroll.js'), ctx);
    let visible = true;
    const scroll = ctx.ytmJamLyricsScroll({
      canRun: () => visible,
      readIndex: () => 0,
      requestFrame: fn => { const id = ++seq; rafs.set(id, fn); return id; },
      cancelFrame: id => rafs.delete(id),
      now: () => now
    });
    const tick = dt => { now += dt; const fns = [...rafs.values()]; rafs.clear(); for (const fn of fns) fn(); };
    scroll.sync(); // stopped --start--> following
    tick(16); // following --tick--> following
    scroll.userScroll(); // following --hold--> held
    tick(1000); // held --tick--> held
    scroll.userScroll(); // held --hold--> held
    tick(4500); // held --resume--> following
    scroll.stop(); // following --stop--> stopped
    scroll.sync(); // stopped --start--> following
    scroll.userScroll(); // following --hold--> held
    visible = false;
    tick(16); // held --stop--> stopped
  }

  // 3. queue-drag: idle -> pressed -> (release | cancel | dragging -> over -> drop | cancel)
  {
    const ctx = vm.createContext({ Math, Boolean, Object });
    ctx.globalThis = ctx;
    ctx[MACHINE_HOOK] = recordHook;
    loadScript(join(EXT, 'machine.js'), ctx);
    loadScript(join(EXT, 'queue-drag.js'), ctx);
    const drag = ctx.ytmJamQueueDrag({ canMove: () => true });
    drag.press({ id: 'a', pointerId: 1, startY: 10 });
    drag.end({ pointerId: 1, cancelled: false }); // pressed --release-->
    drag.press({ id: 'a', pointerId: 1, startY: 10 });
    drag.end({ pointerId: 1, cancelled: true }); // pressed --cancel-->
    drag.press({ id: 'a', pointerId: 1, startY: 10 });
    drag.move({ pointerId: 1, clientY: 30, findBefore: () => 'b' }); // pressed --far-->, dragging --over-->
    drag.end({ pointerId: 1, cancelled: false }); // dragging --drop-->
    drag.press({ id: 'a', pointerId: 1, startY: 10 });
    drag.move({ pointerId: 1, clientY: 30, findBefore: () => null });
    drag.end({ pointerId: 1, cancelled: true }); // dragging --cancel-->
  }

  // 4. update-ui: every checking outcome, every install stage, every fail edge, retry from failed
  {
    const ctx = vm.createContext({ Promise, Error, Boolean, Object, Array, String, Number, JSON });
    ctx.globalThis = ctx;
    ctx[MACHINE_HOOK] = recordHook;
    const { createUpdateUi } = (await loadModule(join(EXT, 'update-ui.js'), ctx)).namespace;
    const dir = { name: 'ext', queryPermission: async () => 'granted', requestPermission: async () => 'granted' };
    const baseDeps = {
      savedFolder: async () => dir, saveFolder: async () => {}, forgetFolder: async () => {},
      pickDirectory: async () => dir, isThisExtension: async () => true,
      downloadChanged: async () => [], writeFiles: async () => {}, landed: async () => true,
      getJamStatus: async () => ({ status: 'idle' }), reloadAfterUpdate: async () => {}
    };
    // checking --current--> upToDate
    await createUpdateUi({ ...baseDeps, checkForUpdate: async () => ({ state: 'current', changed: [] }) }).show();
    // checking --fail--> checkFailed
    await createUpdateUi({ ...baseDeps, checkForUpdate: async () => { throw new Error('err'); } }).show();
    // picking/downloading/installing/verifying fail edges + retry + full success path
    let stageFail = 'pick';
    const ui = createUpdateUi({
      ...baseDeps,
      checkForUpdate: async () => ({ state: 'available', changed: [{ name: 'a.js', sha: '1', url: 'u' }] }),
      isThisExtension: async () => stageFail !== 'pick',
      downloadChanged: async () => { if (stageFail === 'dl') throw new Error('dl'); return []; },
      writeFiles: async () => { if (stageFail === 'write') throw new Error('write'); },
      landed: async () => stageFail !== 'verify'
    });
    await ui.show(); // checking --available--> ready
    for (const f of ['pick', 'dl', 'write', 'verify', 'none']) {
      stageFail = f;
      await ui.start();
    }
  }
});

test('M2 every machine is well-formed: all states reachable, none a trap', () => {
  const problems = [...defined.values()].flatMap(wellFormed);
  assert.deepEqual(problems, []);
});

test('M3 random Jams take every designed transition', () => {
  const missing = [];
  for (const { name, table } of defined.values()) {
    for (const [from, events] of Object.entries(table)) {
      for (const event of Object.keys(events)) if (!taken.get(name)?.has(`${from}|${event}`)) missing.push(`${name}: ${from} --${event}-->`);
    }
  }
  assert.deepEqual(missing, [], `designed but never taken in ${RUNS} random Jams; drive them in the scenarios or remove them`);
});

test('M0 the well-formedness check rejects traps and unreachable states', () => {
  assert.deepEqual(wellFormed({ name: 'ok', initial: 'a', table: { a: { go: 'b' }, b: { back: 'a' } } }), []);
  assert.deepEqual(wellFormed({ name: 'end', initial: 'a', table: { a: { go: 'b' }, b: {} } }), []);
  assert.equal(wellFormed({ name: 'island', initial: 'a', table: { a: { go: 'a' }, b: { go: 'a' } } }).length, 1);
  assert.equal(wellFormed({ name: 'trap', initial: 'a', table: { a: { go: 'b' }, b: { spin: 'c' }, c: { spin: 'b' } } }).length, 2);
});

test('M4 the helper refuses undesigned events, keeps its state, and reports both', () => {
  const log = [];
  const context = vm.createContext({ [MACHINE_HOOK]: e => log.push(e) });
  loadScript(join(EXT, 'machine.js'), context);
  const machine = vm.runInContext('globalThis.ytmJamMachine', context);
  const m = machine('door', 'shut', { shut: { open: 'open' }, open: { shut: 'shut' } });
  assert.equal(m.go('shut'), false);
  assert.equal(m.state, 'shut');
  assert.equal(m.go('open', { by: 'Ruth' }), true);
  assert.deepEqual([m.state, m.data.by], ['open', 'Ruth']);
  assert.deepEqual(log.map(e => e.kind), ['define', 'refused', 'move']);
  assert.throws(() => machine('bad', 'a', { a: { go: 'nowhere' } }));
});

// Chrome injects a file once per frame: machine.js listed for both worlds
// reached only the main world, and content.js died on load (found live).
test('M5 each world loads its own copy of the helper, before the script that uses it', () => {
  assert.equal(readFileSync(join(EXT, 'machine-main.js'), 'utf8'), readFileSync(join(EXT, 'machine.js'), 'utf8'), 'machine-main.js is an exact copy');
  const scripts = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8')).content_scripts;
  const main = scripts.find(c => c.world === 'MAIN').js;
  const isolated = scripts.find(c => c.world !== 'MAIN').js;
  assert.deepEqual(main, ['machine-main.js', 'page.js']);
  assert.deepEqual(isolated, ['machine.js', 'bridge.js', 'lyrics-scroll.js', 'queue-drag.js', 'content.js']);
  assert.equal(new Set([...main, ...isolated]).size, main.length + isolated.length, 'no file in both worlds');
});
