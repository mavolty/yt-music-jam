// Random Jams: fast-check generates who is in the Jam, their browsers and
// networks, and a sequence of things people and machines do. runScenario
// plays it on the simulator under the monitors and returns every violation.
import fc from 'fast-check';
import { createWorld } from './world.mjs';
import { monitor, converged, songOf, expectedAt } from './check.mjs';

const peerOpts = fc.record({
  variant: fc.constantFrom('classic', 'miniplayer'),
  cueChance: fc.constantFrom(0, 0, 0.3),
  stallRate: fc.constantFrom(0, 0, 0.05),
  hidden: fc.boolean(),
  apiFail: fc.constantFrom(0, 0, 0.3)
});

const action = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant('click'), p: fc.nat(7), name: fc.constantFrom('play', 'play', 'next', 'prev', 'back', 'forward') }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('key'), p: fc.nat(7), key: fc.constantFrom(' ', 'j', 'k', 'l', 'N', 'P'), shift: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('scrub'), p: fc.nat(7), frac: fc.oneof(fc.double({ min: 0, max: 1.05, noNaN: true }), fc.constant(''), fc.constant('abc')) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('pick'), p: fc.nat(7), song: fc.nat(11) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('queue'), p: fc.nat(7), song: fc.nat(11), next: fc.boolean(), how: fc.constantFrom('list', 'list', 'context', 'upnext', 'shelf', 'unlinked', 'bare') }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('move'), p: fc.nat(7), i: fc.nat(9), before: fc.option(fc.nat(9)) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('jump'), p: fc.nat(7), i: fc.nat(5) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('remove'), p: fc.nat(7), i: fc.nat(5) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('media'), p: fc.nat(7), action: fc.constantFrom('play', 'pause', 'nexttrack', 'previoustrack', 'seekto'), frac: fc.double({ min: 0, max: 1, noNaN: true }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('chat'), p: fc.nat(7), text: fc.oneof(fc.string({ maxLength: 40 }), fc.constant('Halo 👋'), fc.constant('x'.repeat(600))) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('shift'), p: fc.nat(7), d: fc.constantFrom(0.25, -0.25) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('panelKey'), p: fc.nat(7), key: fc.constantFrom(' ', 'j', 'k') }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('end'), p: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('autoplay'), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('worker'), p: fc.nat(7), down: fc.integer({ min: 0, max: 3000 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('reload'), p: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('drop'), p: fc.nat(7), how: fc.constantFrom('clean', 'silent'), notice: fc.integer({ min: 50, max: 60000 }) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('rejoin'), p: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('hidden'), p: fc.nat(7), on: fc.boolean() }) }
);

export const scenarioArb = (opts = {}) => fc.record({
  seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
  n: fc.integer({ min: 2, max: opts.maxPeers || 8 }),
  hostAutoplay: fc.boolean(),
  strict: fc.boolean(),
  peers: fc.array(peerOpts, { minLength: 8, maxLength: 8 }),
  steps: fc.array(fc.record({ a: action, wait: fc.integer({ min: 0, max: 15000 }) }), { minLength: 1, maxLength: opts.maxSteps || 25 })
});

export async function runScenario(spec, { settleMs = 25000, trace = false, hook } = {}) {
  const tabs = spec.peers.slice(0, spec.n).map((o, i) => ({
    ...o,
    strictAutoplay: spec.strict && i > 0 && i % 2 === 1, // some guests never clicked their tab
    autoplayOn: i === 0 ? spec.hostAutoplay : true
  }));
  const world = await createWorld({ seed: spec.seed, peers: spec.n, tabs });
  const { sim, peers, songs } = world;
  const log = [];
  const say = line => { if (trace) log.push(`${(sim.now % 1e7) / 1000}s ${line}`); };
  const host = peers[0];
  const reply = await world.start(host);
  const code = reply.code;
  world.pick(host, songs.songs[0].videoId);
  await world.run(2000);
  for (const p of peers.slice(1)) await world.join(p, code);
  await world.run(3000);
  const mon = monitor(world);
  hook?.(world);

  for (const { a, wait } of spec.steps) {
    const p = peers[(a.p ?? 0) % peers.length];
    const queue = p.panel.jam?.queue || [];
    const target = p.panel.target;
    const song = target && songOf(world, target.videoId);
    say(`${p?.label} ${JSON.stringify(a)}`);
    const inJam = Boolean(p.panel.target);
    const leak = (what, result) => { if (inJam && result === 'native') mon.violations.push({ rule: 'input-captured', peer: p.label, at: sim.now, detail: `${what} went to YouTube Music itself during a Jam` }); };
    switch (a.t) {
      case 'click': leak(`click ${a.name} (${p.tab.opts.variant})`, world.click(p, a.name)); break;
      case 'key': leak(`key ${a.shift ? 'shift+' : ''}${a.key}`, world.key(p, a.key, { shiftKey: a.shift })); break;
      case 'scrub': world.scrub(p, typeof a.frac === 'number' ? (song ? a.frac * song.duration : a.frac * 100) : a.frac); break;
      case 'pick': world.pick(p, songs.songs[a.song % songs.songs.length].videoId); break;
      case 'queue': leak('queue menu', world.queueMenu(p, songs.songs[a.song % songs.songs.length].videoId, a.next, a.how)); break;
      case 'move': if (queue.length) world.panelIntent(p, { kind: 'move', id: queue[a.i % queue.length].id, before: a.before === null ? null : queue[a.before % queue.length].id }); break;
      case 'jump': if (queue.length) world.panelIntent(p, { kind: 'jump', id: queue[a.i % queue.length].id }); break;
      case 'remove': if (queue.length) world.panelIntent(p, { kind: 'remove', id: queue[a.i % queue.length].id }); break;
      case 'media': world.mediaKey(p, a.action, { seekTime: song ? a.frac * song.duration : 0 }); break;
      case 'chat': world.chat(p, a.text); break;
      case 'shift': world.lyricsShift(p, a.d); break;
      case 'panelKey': world.panelKey(p, a.key); break;
      case 'end': if (song) world.scrub(p, Math.max(0, song.duration - 2)); break;
      case 'autoplay': host.tab.setOpt('autoplayOn', a.on); break;
      case 'worker': await world.restartWorker(p, a.down); break;
      case 'reload': world.reloadTab(p); break;
      case 'drop': world.dropNetwork(p, a.how, a.notice, a.how === 'silent' ? a.notice * 2 : undefined); break;
      case 'rejoin': if (p !== host) { await world.leave(p); await world.run(500); await world.join(p, code); } break;
      case 'hidden': p.tab.setOpt('hidden', a.on); break;
    }
    await world.run(wait);
  }
  // Leave the world alone: networks heal, people stop touching things.
  await world.run(settleMs);
  // Eventual agreement: a check landing on a write still in flight is
  // re-checked once, 5 s later; only what persists is reported.
  let problems = converged(world);
  if (problems.length) { await world.run(5000); problems = converged(world); }
  mon.stop();
  const host2 = peers[0];
  return {
    violations: mon.violations,
    problems,
    stats: mon.stats,
    log,
    summary: () => {
      const now = sim.now;
      return peers.map(p => {
        const play = p.session.get('jam')?.state?.play;
        const pl = world.player(p);
        return `${p.label}${p === host2 ? '(host)' : ''} jam=${play ? `${play.videoId}@${expectedAt(play, now).toFixed(1)} ${play.playing ? '▶' : '⏸'} v${play.v}` : '-'} player=${pl.videoId}@${pl.time.toFixed(1)} ${pl.paused ? '⏸' : '▶'} s${pl.state} rs${pl.readyState} ws=${p.ws?.readyState}`;
      }).join('\n');
    },
    world
  };
}
