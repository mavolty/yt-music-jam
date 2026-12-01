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
import { EXT, loadScript, MACHINE_HOOK } from '../sim/core.mjs';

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
  assert.deepEqual(isolated, ['machine.js', 'content.js']);
  assert.equal(new Set([...main, ...isolated]).size, main.length + isolated.length, 'no file in both worlds');
});
