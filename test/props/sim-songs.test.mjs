// Song changes, the end of a song and players that will not start: every
// bug fixed here so far, as properties over random Jams in the simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 20);
const setup = fc.record({
  seed: fc.integer({ min: 1, max: 1e9 }),
  peers: fc.integer({ min: 2, max: 4 }),
  variant: fc.constantFrom('classic', 'miniplayer'),
  who: fc.nat(3),
  stall: fc.constantFrom(0, 0.05)
});
const tabs = (s, extra = () => ({})) => Array.from({ length: s.peers }, (_, i) => ({ variant: s.variant, stallRate: s.stall, ...extra(i) }));
const key = play => `${play.v}|${play.by}`;

// cf0506b: Previous asked the Host's YouTube Music for its own history,
// which is empty in a Jam. Previous within 3 s walks back through the Jam.
test('B06 Previous walks back through the songs the Jam played', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.array(fc.integer({ min: 1, max: 11 }), { minLength: 1, maxLength: 4 }), async (s, picks) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s) });
    const history = [j.play(j.host).videoId];
    for (const n of picks) {
      const id = j.world.songs.songs[n].videoId;
      if (id === history.at(-1)) continue;
      j.world.pick(j.peers[(s.who + n) % s.peers], id);
      await j.world.run(5000);
      history.push(id);
    }
    // Previous goes back only within the first 3 s of a song: restart this one.
    j.world.click(j.host, 'prev');
    await j.world.run(1200);
    assert.equal(j.play(j.host).videoId, history.at(-1));
    const p = j.peers[s.who % s.peers];
    for (let i = history.length - 2; i >= 0; i--) {
      j.world.click(p, 'prev');
      await j.world.run(1200); // within 3 s of the new song: Previous goes back
      assert.ok(j.agreed(), 'everyone agrees after Previous');
      assert.equal(j.play(p).videoId, history[i], `Previous #${history.length - 1 - i} should land on ${history[i]}`);
    }
    assert.ok(await j.followsWithin(8000), 'players follow');
  }), { numRuns: RUNS });
});

// a12a892: Next bounced back to the old song. After Next everyone lands on
// one new song and nobody's player returns to the old one.
test('B08 Next never bounces back', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.boolean(), fc.boolean(), async (s, queued, viaKey) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s) });
    const p = j.peers[s.who % s.peers];
    if (queued) { j.world.queueMenu(j.peers[(s.who + 1) % s.peers], j.world.songs.songs[5].videoId); await j.world.run(1500); }
    const old = j.play(p).videoId;
    if (viaKey) j.world.key(p, 'j'); else j.world.click(p, 'next');
    // Someone else changes the queue around the same moment: their state frame
    // may still carry the old song, and must not win over Next.
    const busy = j.peers[(s.who + 1) % s.peers];
    j.world.sim.after(s.seed % 400, () => j.world.queueMenu(busy, j.world.songs.songs[9].videoId), 'test');
    let bounced = null;
    const watch = () => { for (const q of j.peers) if (j.world.player(q).videoId === old && j.play(q).videoId !== old && j.world.sim.now - t0 > 6000) bounced = q.label; };
    const t0 = j.world.sim.now;
    for (let i = 0; i < 160; i++) { await j.world.run(100); watch(); }
    assert.ok(j.agreed());
    const now = j.play(p).videoId;
    assert.ok(await j.followsWithin(6000));
    assert.notEqual(now, old, 'Next moved on');
    if (queued) assert.ok([j.world.songs.songs[5].videoId, j.world.songs.songs[9].videoId].includes(now), 'a queued song plays');
    assert.equal(bounced, null, `${bounced} went back to the old song`);
    assert.ok(j.following());
  }), { numRuns: RUNS });
});

// 0.1.3: with the duration still unknown while a song loads, Play was dropped.
test('B10 Play works while the duration is still unknown', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 200, max: 4000 }), async (s, loadMs) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, () => ({ loadDelay: [loadMs, loadMs] })) });
    const p = j.peers[s.who % s.peers];
    j.world.click(p, 'play'); // pause
    await j.world.run(3000);
    j.world.pick(j.peers[(s.who + 1) % s.peers], j.world.songs.songs[3].videoId);
    await j.world.run(150); // media not loaded yet: duration NaN everywhere
    if (!j.play(p).playing) j.world.click(p, 'play');
    await j.world.run(loadMs + 2000);
    assert.ok(j.play(p).playing, 'the Jam plays');
    assert.ok(await j.followsWithin(8000), JSON.stringify(j.peers.map(q => j.world.player(q))));
  }), { numRuns: RUNS });
});

// 0.1.3: picking B while A was still loading rolled the Jam back to A. Found
// again here: on a Guest, two quick clicks lost the second when the first
// landed while the second was still on its way (the first looked unchosen,
// so the Guest reloaded the Jam's song, which cancelled the second).
// (Two different people picking at once may land on either: that is LWW.)
test('B11 a song picked during another load is the one that plays', async () => {
  const timing = fc.oneof(
    // The first click lands, then the second click, then the sync tick sees
    // the first with both picks pending (a newer navigation cancels an
    // in-flight one, so the first must land before the second click).
    fc.record({ nav: fc.constant(200), gap: fc.integer({ min: 205, max: 295 }) }),
    fc.record({ nav: fc.constant(null), gap: fc.integer({ min: 0, max: 1500 }) })
  );
  await fc.assert(fc.asyncProperty(setup, timing, async (s, { nav, gap }) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, () => (nav ? { navDelay: [nav, nav] } : {})) });
    const p = j.peers[1 + (s.who % (s.peers - 1))]; // a Guest
    const [a, b] = [j.world.songs.songs[2].videoId, j.world.songs.songs[7].videoId];
    j.world.pick(p, a);
    await j.world.run(gap);
    j.world.pick(p, b);
    await j.world.run(5000);
    assert.ok(j.agreed());
    assert.equal(j.play(p).videoId, b);
    assert.ok(await j.followsWithin(8000));
  }), { numRuns: Math.max(RUNS, 40) });
});

// Today's report: with no queue and the Host's autoplay off, the song ended
// and the Jam stayed "playing" past the end, so Play read as Pause and every
// player sat unstarted.
test('B19 with nothing next the Jam stops at the start, and Play starts everyone', async () => {
  await fc.assert(fc.asyncProperty(setup, async s => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, i => (i === 0 ? { autoplayOn: false } : {})) });
    const song = j.song(j.play(j.host).videoId);
    j.world.scrub(j.peers[s.who % s.peers], song.duration - 2);
    await j.world.run(7000); // ends ~2 s in; stopped ~4 s after that
    for (const q of j.peers) assert.deepEqual([j.play(q).playing, j.play(q).pos, j.play(q).videoId], [false, 0, song.videoId], `${q.label} stopped at the start`);
    const p = j.peers[(s.who + 1) % s.peers];
    const n = p.intents.length;
    j.world.click(p, 'play');
    await j.world.run(6000);
    assert.deepEqual(p.intents.slice(n).map(r => r.intent.kind), ['play'], 'one press, and it is Play');
    assert.ok(j.play(p).playing, 'the Jam plays');
    assert.ok(await j.followsWithin(6000), JSON.stringify(j.peers.map(q => j.world.player(q))));
  }), { numRuns: RUNS });
});

// Today: YouTube Music leaves some loads unstarted (no media until told to
// play); the extension never told it.
test('B20 a player left unstarted is started', async () => {
  await fc.assert(fc.asyncProperty(setup, async s => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, () => ({ cueChance: 1 })) });
    j.world.pick(j.peers[s.who % s.peers], j.world.songs.songs[4].videoId);
    assert.ok(await j.followsWithin(10000), JSON.stringify(j.peers.map(q => j.world.player(q))));
    for (const q of j.peers) assert.deepEqual(q.panel.toasts.filter(t => /not starting/.test(t.text)), [], `${q.label} was told to press play`);
  }), { numRuns: RUNS });
});

// Today: Chrome blocks play on a tab nobody clicked. The tab says so, and
// its own Play starts it without pausing anyone else.
test('B21 a tab Chrome blocks says so, and its Play joins without pausing others', async () => {
  await fc.assert(fc.asyncProperty(setup, async s => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, i => ({ stallRate: 0, ...(i === 1 ? { strictAutoplay: true } : {}) })) });
    const blocked = j.peers[1];
    await j.world.run(6000);
    assert.ok(j.world.player(blocked).paused, 'Chrome kept it paused');
    assert.ok(blocked.panel.toasts.some(t => /not starting/.test(t.text)), 'the tab told its person');
    const write = key(j.play(j.host));
    j.world.click(blocked, 'play');
    await j.world.run(4000);
    assert.equal(key(j.play(j.host)), write, 'nobody else was paused');
    assert.ok(await j.followsWithin(6000), JSON.stringify(j.peers.map(q => j.world.player(q))));
  }), { numRuns: RUNS });
});

// Today: YouTube Music's "ended" state lingers after the Jam restarts a song
// that ended, which read as the end again and stopped the Jam.
test('B22 Play, Previous or a tap right after a song ends restart it for everyone', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom('play-in-window', 'natural-end', 'prev-after-stop', 'play-after-stop'), async (s, how) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, i => (i === 0 ? { autoplayOn: false } : {})) });
    const song = j.song(j.play(j.host).videoId);
    const p = j.peers[s.who % s.peers];
    j.world.scrub(p, song.duration - 1.5);
    if (how === 'natural-end') {
      // The Host's YouTube Music ran into the end by itself; with its autoplay
      // off nothing moves it on, so its "ended" state lingers (seen live).
      await j.world.run(1200);
      j.host.tab.input.reachEnd();
    }
    await j.world.run(how === 'play-in-window' ? 2500 : how === 'natural-end' ? 1300 : 9000); // past the end, still in the 4 s window
    // A stopped song sits at 0:00, so Previous goes back to the song before it.
    const back = j.play(p).trail?.at(-1)?.videoId;
    if (how === 'prev-after-stop') { j.world.click(p, 'prev'); await j.world.run(1500); if (!j.play(p).playing) j.world.click(p, 'play'); } else j.world.click(p, 'play');
    await j.world.run(12000);
    assert.equal(j.play(p).videoId, how === 'prev-after-stop' && back ? back : song.videoId);
    assert.ok(j.play(p).playing, 'still playing 12 s later');
    assert.ok(j.pos(p) > 5 && j.pos(p) < 20, `restarted from the top: at ${j.pos(p)}`);
    assert.ok(await j.followsWithin(6000));
  }), { numRuns: RUNS });
});

// Found by the fuzzer: the stop timer lived in the service worker; a worker
// restart right after the song ended lost it, and the page reported the end
// only once, so the Jam stayed "playing" past the end.
test('B26 the stop at the end survives the Host worker restarting', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 0, max: 4500 }), fc.integer({ min: 0, max: 2000 }), async (s, after, down) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, i => (i === 0 ? { autoplayOn: false } : {})) });
    const song = j.song(j.play(j.host).videoId);
    j.world.scrub(j.host, song.duration - 1);
    await j.world.run(1500 + after);
    await j.world.restartWorker(j.host, down);
    await j.world.run(16000);
    for (const q of j.peers) assert.equal(j.play(q).playing, false, `${q.label} still "playing" ${j.pos(q).toFixed(1)} s into a ${song.duration.toFixed(1)} s song`);
  }), { numRuns: RUNS });
});

// Found by the fuzzer: the learned seek lead trusted the first reading after
// a seek; if something else moved the player in between (YTM resetting it,
// a stall), the lead blew up and playback hopped for seconds. A first fix
// that ignored big misses then could not recover from a wrong lead.
test('B27 an outside jump right after a sync seek does not throw the sync off', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.double({ min: 0.2, max: 0.6, noNaN: true }), fc.integer({ min: 0, max: 150 }), fc.nat(3), async (s, frac, gap, which) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, () => ({ stallRate: 0 })) });
    const p = j.peers[s.who % s.peers];
    const q = j.peers[which % s.peers];
    const song = j.song(j.play(p).videoId);
    j.world.scrub(p, Math.min(frac * song.duration, song.duration - 25));
    await j.world.run(5000 + gap);
    // YTM moves q's player 3 s back on its own; the extension's catch-up seek
    // follows, and YTM jumps once more right after it (to 0:00), so the first
    // reading after that seek says nothing about seek latency.
    const video = q.tab.context.document.querySelector('video');
    video.currentTime = Math.max(0, video.currentTime - 3);
    q.tab.input.jumpAfterNextSeek();
    // From 0.6 s on nobody hops by more than 0.5 s (a thrown-off lead
    // overshoots by up to 1.5 s); from 3 s on, all within the sync bound.
    const worst = [0, 0];
    for (let i = 0; i < 80; i++) {
      await j.world.run(100);
      if (i >= 6) for (const r of j.peers) {
        const pl = j.world.player(r);
        const off = pl.paused || pl.videoId !== j.play(r).videoId ? Infinity : Math.abs(pl.time - j.pos(r));
        worst[i >= 30 ? 1 : 0] = Math.max(worst[i >= 30 ? 1 : 0], off);
      }
    }
    assert.ok(worst[0] < 0.5 && worst[1] < 0.25, `off by ${worst[0].toFixed(3)} s at 0.6-3 s and ${worst[1].toFixed(3)} s at 3-8 s`);
  }), { numRuns: Math.max(RUNS, 60) });
});

// Found in review: in the last 0.3 s, while the song still played (the
// button showing pause), a press restarted the song instead of pausing.
test('B30 a press while the end is still playing pauses, it does not restart', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 0, max: 250 }), async (s, early) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, () => ({ stallRate: 0 })) });
    const p = j.peers[s.who % s.peers];
    const song = j.song(j.play(p).videoId);
    j.world.scrub(p, song.duration - 3);
    await j.world.until(() => j.pos(p) >= song.duration - 0.29 + early / 1000, 6000);
    if (j.world.player(p).paused) return; // the hold got there first: nothing playing to pause
    const n = p.intents.length;
    j.world.click(p, 'play');
    await j.world.run(300);
    assert.deepEqual(p.intents.slice(n).filter(r => r.intent.kind !== 'ended').map(r => r.intent.kind), ['pause']);
  }), { numRuns: RUNS });
});

// Found by fast-check (B10's rare counterexample): someone started the Jam
// (a pick, or Play); another person's player was still loading, so their
// button showed Play, and pressing it sent Pause to everyone.
test('B31 Play on a player still starting never pauses the Jam', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom('pick', 'play'), fc.integer({ min: 0, max: 1500 }), fc.integer({ min: 300, max: 3000 }), async (s, how, after, loadMs) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabs(s, () => ({ stallRate: 0, loadDelay: [loadMs, loadMs] })) });
    const p = j.peers[s.who % s.peers];
    const other = j.peers[(s.who + 1) % s.peers];
    j.world.click(p, 'play'); // pause
    await j.world.run(3000);
    if (how === 'pick') j.world.pick(other, j.world.songs.songs[3].videoId);
    else j.world.click(other, 'play');
    await j.world.run(after);
    if (j.world.player(p).paused) j.world.click(p, 'play'); // their button shows Play
    await j.world.run(loadMs + 3000);
    assert.ok(j.play(p).playing, 'the Jam still plays');
    assert.ok(await j.followsWithin(6000));
  }), { numRuns: Math.max(RUNS, 40) });
});
