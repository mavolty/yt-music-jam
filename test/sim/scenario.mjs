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
  { weight: 1, arbitrary: fc.record({ t: fc.constant('scrubcancel'), p: fc.nat(7) }) },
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
  { weight: 1, arbitrary: fc.record({ t: fc.constant('hidden'), p: fc.nat(7), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('joinbad'), p: fc.nat(7) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('rebegin'), p: fc.nat(7) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('joinleave'), p: fc.nat(7) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('joindrop'), p: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('silentwait'), p: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('updatecheck'), p: fc.nat(7) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('endwait'), p: fc.nat(7), how: fc.constantFrom('reload', 'leave') }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('roomttl') }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('hostaway') }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('hostback') }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('hostrejoin'), p: fc.nat(7) }) }
);

export const scenarioArb = (opts = {}) => fc.record({
  seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
  n: fc.integer({ min: 2, max: opts.maxPeers || 8 }),
  hostAutoplay: fc.boolean(),
  strict: fc.boolean(),
  peers: fc.array(peerOpts, { minLength: 8, maxLength: 8 }),
  steps: fc.array(fc.record({ a: action, wait: fc.integer({ min: 0, max: 15000 }) }), { minLength: 1, maxLength: opts.maxSteps || 25 })
});

export async function runScenario(spec, { settleMs = 25000, trace = false, hook, fetchImpl } = {}) {
  const tabs = spec.peers.slice(0, spec.n).map((o, i) => ({
    ...o,
    strictAutoplay: spec.strict && i > 0 && i % 2 === 1, // some guests never clicked their tab
    autoplayOn: i === 0 ? spec.hostAutoplay : true
  }));
  const world = await createWorld({ seed: spec.seed, peers: spec.n, tabs, fetchImpl });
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
      case 'scrubcancel': { const node = world.scrubDown(p, 5); world.scrubCancel(p, node); break; }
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
      // A code nobody ever started: the relay has no room for it.
      case 'joinbad': if (p !== host) await world.join(p, 'ZZZZ99'); break;
      // A second begin while the first is still building (a double-click);
      // a leave that lands while the join it follows is still building, or
      // while the new socket is still opening.
      case 'rebegin': if (p !== host) { world.popup(p, { type: 'join', code, name: 'Again' }); world.popup(p, { type: 'join', code, name: 'Again 2' }); await world.run(1500); } break;
      case 'joinleave': if (p !== host) { const was = p.ws; world.popup(p, { type: 'join', code, name: 'Brief' }); await world.until(() => p.ws?.conn && p.ws !== was, 200); world.popup(p, { type: 'leave' }); await world.run(1500); } break;
      // A drop that lands while the new socket is still opening, then a
      // leave that lands while the reconnect is counting down.
      case 'joindrop': if (p !== host) { const was = p.ws; world.popup(p, { type: 'join', code, name: 'Brief' }); await world.until(() => p.ws && p.ws !== was, 200); p.ws.close(); sim.after(100, () => world.popup(p, { type: 'leave' }), 'test'); await world.run(2500); } break;
      // A silent drop nobody's OS notices: only the heartbeat can catch it.
      case 'silentwait': world.dropNetwork(p, 'silent'); await world.run(20000); break;
      // The update alarm and the popup's check land together.
      case 'updatecheck': if (p.worker) { p.worker.chrome.alarms.onAlarm.fns[0]?.({ name: 'update-check' }); world.popup(p, { type: 'check-update' }); await world.run(2000); } break;
      // The song ends on the Host with nothing queued; the 4 s autoplay wait
      // is then interrupted by a Host tab reload or by leaving the Jam.
      // The Host's own autoplay is off, so nothing adopts a next song and
      // the wait really runs.
      case 'endwait': {
        const q = host;
        const nowPlaying = q.panel.target && songOf(world, q.panel.target.videoId);
        if (nowPlaying) {
          q.tab.setOpt('autoplayOn', false);
          world.click(q, 'play'); // the Jam starts paused in these scenarios
          await world.run(600);
          world.scrub(q, Math.max(0, nowPlaying.duration - 0.5));
          await world.run(1200);
          if (a.how === 'reload') world.reloadTab(q);
          else await world.leave(q);
          await world.run(6000);
        }
        break;
      }
      // The lyrics machine's redirects, driven by injecting the page's song
      // intents directly (a page pick would carry them through the same
      // handler): each phase of a fetch is visited deterministically. Songs
      // fetched before are cached - a redirect to them is a recall - and
      // never-fetched ones are a fresh search; untitled ones park the machine
      // in the title wait.
      case 'lyricsdance': {
        const unused = [3, 5, 9, 7, 10, 11].map(i => songs.songs[i % songs.songs.length].videoId);
        const b = songs.songs[8].videoId; // fetched first, cached afterwards
        const lyricState = () => {
          for (let i = world.machineLog.length - 1; i >= 0; i--) {
            const rec = world.machineLog[i];
            if (rec.kind === 'move' && rec.name === 'lyrics' && rec.owner === `bg-${p.label}`) return rec.to;
          }
          return 'idle';
        };
        const untilLyrics = async (state, ms = 4000) => {
          const end = sim.now + ms;
          while (lyricState() !== state && sim.now < end) await world.run(20);
          return lyricState() === state;
        };
        const song = (videoId, untitled = false) => {
          const meta = songs.get(videoId);
          return { kind: 'song', auto: false, song: untitled ? { videoId } : { videoId, title: meta.title, artist: meta.author } };
        };
        const pick = videoId => world.panelIntent(p, song(videoId));
        const pickUntitled = videoId => world.panelIntent(p, song(videoId, true));

        pick(b); // the opening fetch: b is cached from here on
        await untilLyrics('ready', 8000);
        if (a.leave) {
          // clear from each busy state: the title wait, the YTM question,
          // the LRCLIB search
          pickUntitled(unused[0]);
          if (await untilLyrics('finding')) await world.leave(p);
          await world.run(300);
          await world.join(p, code);
          await world.run(500);
          pick(unused[0]);
          if (await untilLyrics('asking')) await world.leave(p);
          await world.run(300);
          await world.join(p, code);
          await world.run(500);
          pick(unused[0]);
          if (await untilLyrics('searching')) await world.leave(p);
          await world.run(300);
          await world.join(p, code);
          await world.run(500);
          break;
        }
        // find from asking (a fresh song interrupts), then recall from asking
        pick(unused[0]);
        if (await untilLyrics('asking')) pick(b);
        await untilLyrics('ready', 6000);
        // find from searching (a second fresh song interrupts the first),
        // then recall from searching
        pick(unused[1]);
        if (await untilLyrics('searching')) pick(unused[2]);
        await untilLyrics('ready', 6000);
        pick(unused[3]);
        if (await untilLyrics('searching')) pick(b);
        await untilLyrics('ready', 6000);
        // recall from ready (a cached song that is not the current one)
        pick(unused[2]);
        await untilLyrics('ready', 4000);
        // find and recall from finding: an untitled song parks the machine
        pickUntitled(unused[3]);
        if (await untilLyrics('finding')) pick(b);
        await untilLyrics('ready', 6000);
        pickUntitled(unused[4]);
        if (await untilLyrics('finding')) pick(unused[5]);
        await world.run(2500);
        break;
      }
      // A room started hours ago: its 12 h TTL is nearly up. The relay
      // deploys mid-room; the Room rebuilds from storage on the next event
      // and the shortened TTL ends it.
      case 'roomttl': {
        const roomId = world.stored(host)?.session?.roomId;
        const entry = roomId && world.relay.rooms.get(roomId);
        const meta = entry?.room && entry.storage.get('meta');
        if (meta && !meta.ended) {
          entry.storage.set('meta', { ...meta, expires: sim.now + 2000 });
          world.relay.redeploy(roomId);
        }
        break;
      }
      // The host's connection dies and the worker stays down past the grace;
      // a guest rejoins meanwhile, then knocks on the ended room.
      case 'hostaway': {
        world.dropNetwork(host, 'clean', 150);
        await world.run(100);
        if (host.worker) { host.worker.timers.dispose(); host.worker = null; }
        await world.run(400);
        const awayGuest = peers.find(q => q !== host);
        await world.leave(awayGuest);
        await world.run(300);
        await world.join(awayGuest, code);
        await world.run(31500);
        await world.join(awayGuest, code);
        break;
      }
      // The host flaps: a silent drop reconnects while the relay still holds
      // the old socket, then a clean drop plus worker restart lands in the
      // host-away window, and the host comes back inside the grace.
      case 'hostback': {
        world.dropNetwork(host, 'silent', 800, 60000);
        await world.run(1500);
        world.dropNetwork(host, 'clean', 150);
        await world.run(100);
        await world.restartWorker(host, 150);
        const backGuest = peers.find(q => q !== host);
        await world.leave(backGuest);
        await world.run(200);
        await world.join(backGuest, code);
        await world.run(2000);
        break;
      }
      // The host ends the Jam and then knocks on it again.
      case 'hostrejoin':
        await world.leave(p);
        await world.run(800);
        await world.join(p, code);
        break;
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
