// The end of a song and songs YouTube Music changes by itself, as reported
// 2026-12-03: "autoplay on, the song ends, the queue (YouTube Music's own)
// moves on, but the old song starts again" - a Host alone in a Jam.
// Reproduced live (jamctl, real YouTube Music) before these properties.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 20);
const quiet = { stallRate: 0, navDelay: [40, 300], loadDelay: [80, 600] };

// The songs a player loaded after the one it was on when `mark` was taken:
// what the person heard next, in order.
const mark = tab => tab.model.history.length;
const heardSince = (tab, at) => [...tab.model.history.slice(at + 1), tab.model.dataId];

// Seen live: a song picked in YouTube Music while the service worker was slow
// to answer (waking up, busy) played for 2 s, then the page loaded the Jam's
// old song again - over the person's pick, or over YouTube Music's autoplay.
// The page took 2 s of silence for "the session said no"; the session never
// refuses a report, and the bridge holds an unsent one for 10 s.
test('B100 a song YouTube Music moved to is never undone while the worker is slow to answer', async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 1, max: 3 }), fc.nat(2),
    fc.integer({ min: 2300, max: 8000 }), fc.integer({ min: 0, max: 400 }),
    async (seed, peers, which, down, at) => {
      const j = await jam({ seed, peers, tabs: Array.from({ length: peers }, () => quiet) });
      const p = j.peers[which % peers];
      const old = j.play(p).videoId;
      const pick = j.world.songs.songs.find(s => s.videoId !== old && s.videoId !== j.world.songs.next(old)).videoId;
      const before = mark(p.tab);
      await j.world.restartWorker(p, down, { ms: at, fn: () => j.world.pick(p, pick) });
      await j.world.run(12000);
      const heard = heardSince(p.tab, before);
      assert.deepEqual(heard, [pick], `${p.label} heard ${heard.join(' -> ')} after picking ${pick} (old ${old})`);
      for (const q of j.peers) assert.equal(j.play(q).videoId, pick, `${q.label}'s Jam is on ${j.play(q).videoId}`);
      assert.ok(await j.followsWithin(8000), 'everyone follows the pick');
      assert.deepEqual(j.errors(), []);
    }), { numRuns: RUNS });
});

// Seen live: when the page could not hold the song at its end (its main thread
// busy for a moment), YouTube Music's autoplay moved its queue on by itself,
// and the extension's own nextVideo() moved it on once more: a song skipped,
// every time. With songs queued in the Jam, the late autoplay report popped
// a second one.
test('B101 a song that runs to its end by itself is followed by the next song, none skipped', async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 1, max: 3 }),
    fc.integer({ min: 450, max: 3000 }), fc.integer({ min: 0, max: 2 }),
    async (seed, peers, busy, queued) => {
      const j = await jam({ seed, peers, tabs: Array.from({ length: peers }, () => quiet) });
      const old = j.play(j.host).videoId;
      const others = j.world.songs.songs.filter(s => s.videoId !== old && s.videoId !== j.world.songs.next(old));
      for (const s of others.slice(0, queued)) {
        j.world.panelIntent(j.host, { kind: 'enqueue', song: { videoId: s.videoId, title: s.title, artist: s.author } });
        await j.world.run(300);
      }
      const want = queued ? others[0].videoId : j.world.songs.next(old);
      const song = j.song(old);
      j.world.scrub(j.host, song.duration - 2);
      await j.world.until(() => j.pos(j.host) > song.duration - 0.45, 5000);
      j.world.blockMain(j.host, busy); // the media runs into its end meanwhile
      await j.world.run(busy + 6000);
      for (const q of j.peers) assert.equal(j.play(q).videoId, want, `${q.label}'s Jam went ${old} -> ${j.play(q).videoId}, wanted ${want}`);
      assert.ok(await j.followsWithin(8000), 'everyone follows');
      assert.equal(j.play(j.host).videoId, want, 'and stays there');
      assert.deepEqual(j.errors(), []);
    }), { numRuns: RUNS });
});

// The user's report itself: both at once. The Host's song runs to its end
// while its worker is down; YouTube Music's autoplay moves on meanwhile, and
// the page reports both the end and the autoplay (and, past 6 s, the end
// again). Once the worker answers them, the Jam moves on once: to YouTube Music's next song, or with songs
// queued in the Jam, to the first of them (the autoplay report, read after
// the end already popped it, must not pop another).
test('B102 a song that ends while the Host worker is down moves on once', async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 1, max: 3 }),
    fc.integer({ min: 450, max: 1500 }), fc.integer({ min: 2300, max: 8000 }), fc.integer({ min: 0, max: 2 }),
    async (seed, peers, busy, down, queued) => {
      const j = await jam({ seed, peers, tabs: Array.from({ length: peers }, () => quiet) });
      const old = j.play(j.host).videoId;
      const others = j.world.songs.songs.filter(s => s.videoId !== old && s.videoId !== j.world.songs.next(old));
      for (const s of others.slice(0, queued)) {
        j.world.panelIntent(j.host, { kind: 'enqueue', song: { videoId: s.videoId, title: s.title, artist: s.author } });
        await j.world.run(300);
      }
      const want = queued ? others[0].videoId : j.world.songs.next(old);
      const song = j.song(old);
      j.world.scrub(j.host, song.duration - 2);
      await j.world.until(() => j.pos(j.host) > song.duration - 0.9, 5000);
      const before = mark(j.host.tab);
      await j.world.restartWorker(j.host, down, { ms: 400, fn: () => j.world.blockMain(j.host, busy) });
      await j.world.run(12000);
      for (const q of j.peers) assert.equal(j.play(q).videoId, want, `${q.label}'s Jam went ${old} -> ${j.play(q).videoId}, wanted ${want}`);
      assert.ok(await j.followsWithin(8000), 'everyone follows');
      if (!queued) {
        const heard = heardSince(j.host.tab, before);
        assert.deepEqual(heard, [want], `the Host heard ${heard.join(' -> ')} after ${old} ended`);
      }
      assert.deepEqual(j.errors(), []);
    }), { numRuns: RUNS, examples: [[1, 1, 450, 5401, 2]] }); // found in review: the end, its 6 s retry and the autoplay all held, two songs popped
});

// Seen live: after the extension was reloaded (chrome://extensions) under an
// open YouTube Music tab, the old page script still thought it was in the Jam.
// Its buttons and keys went to a content script cut off from the extension,
// so nothing happened, and at the end of the song it held the player paused,
// waiting for an answer that never came. Cut off, the tab must be plain
// YouTube Music again until it is reloaded.
test('B103 a tab cut off by an extension reload is plain YouTube Music again', async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 1, max: 2 }), fc.nat(1),
    fc.constantFrom('click', 'key', 'mediaKey'),
    async (seed, peers, which, how) => {
      const j = await jam({ seed, peers, tabs: Array.from({ length: peers }, () => quiet) });
      const p = j.peers[which % peers];
      const old = j.play(p).videoId;
      j.world.reloadExtension(p);
      await j.world.run(500);
      const press = { click: () => j.world.click(p, 'next'), key: () => j.world.key(p, 'j'), mediaKey: () => j.world.mediaKey(p, 'nexttrack') }[how];
      press();
      await j.world.run(3000);
      const second = j.world.songs.next(old);
      assert.equal(j.world.player(p).videoId, second, `${how} Next moved ${old} -> ${j.world.player(p).videoId}`);
      assert.equal(j.world.player(p).paused, false, 'and plays it');
      // The song runs to its end: YouTube Music's autoplay moves on by itself.
      j.world.scrub(p, j.song(second).duration - 2);
      await j.world.run(6000);
      const player = j.world.player(p);
      assert.equal(player.videoId, j.world.songs.next(second), `the end of ${second} moved to ${player.videoId}`);
      assert.equal(player.paused, false, 'playing, not held at the end');
      assert.equal(player.rate, 1, 'no sync nudges');
      assert.deepEqual(j.errors(), []);
    }), { numRuns: RUNS });
});
