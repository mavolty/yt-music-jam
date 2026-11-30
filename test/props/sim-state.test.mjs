// The shared state across people, workers and networks: every bug fixed
// here so far, and the ones the fuzzer and the z3 proofs found, as
// properties over random Jams in the simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 20);
const setup = fc.record({ seed: fc.integer({ min: 1, max: 1e9 }), peers: fc.integer({ min: 2, max: 5 }), who: fc.nat(4) });
const key = play => (play ? `${play.v}|${play.by}` : null);

// 0.1.x: two people adding at once lost one addition.
test('B13 songs added at the same moment all survive, in one order everywhere', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.array(fc.tuple(fc.nat(4), fc.nat(11), fc.boolean()), { minLength: 2, maxLength: 12 }), async (s, adds) => {
    const j = await jam({ seed: s.seed, peers: s.peers });
    for (const [who, song, next] of adds) j.world.queueMenu(j.peers[who % s.peers], j.world.songs.songs[song].videoId, next);
    await j.world.run(5000);
    const orders = j.peers.map(p => JSON.stringify(p.panel.jam.queue.map(i => i.id)));
    assert.equal(JSON.parse(orders[0]).length, adds.length, 'every addition is queued');
    assert.ok(orders.every(o => o === orders[0]), 'same order for everyone');
  }), { numRuns: RUNS });
});

// c19329b: recovery when Chrome stops and restarts the service worker.
test('B14 a restarted worker keeps the Jam, its chat and its version order', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 0, max: 3000 }), fc.boolean(), fc.double({ min: 0, max: 1.1, noNaN: true }), async (s, down, actFirst, pressAt) => {
    const j = await jam({ seed: s.seed, peers: s.peers });
    const p = j.peers[s.who % s.peers];
    j.world.chat(p, 'before the restart');
    j.world.queueMenu(p, j.world.songs.songs[4].videoId);
    if (actFirst) j.world.click(p, 'play');
    await j.world.run(2000);
    const before = j.world.stored(p);
    // Press while the worker is down, or the moment it is back: before it has
    // restored the Jam or heard anyone's state.
    const wasPlaying = j.world.stored(p).state.play.playing;
    await j.world.restartWorker(p, down, { ms: Math.round(down * pressAt), fn: () => j.world.click(p, 'play') });
    await j.world.run(4000);
    assert.equal(j.play(j.peers[(s.who + 1) % s.peers]).playing, !wasPlaying, 'the first press after the restart reached everyone');
    await j.world.run(2000);
    const after = j.world.stored(p);
    assert.ok(after, 'the Jam survived');
    assert.ok(after.state.play.v >= before.state.play.v, 'versions never go back');
    assert.deepEqual(Object.keys(after.state.items).sort(), Object.keys(before.state.items).sort());
    j.world.click(p, 'play'); // and it still acts for everyone
    await j.world.run(4000);
    assert.ok(j.agreed(), 'everyone agrees after acting');
    for (const q of j.peers) assert.ok(q.panel.chat.some(m => m.text === 'before the restart'), `${q.label} has the chat`);
    assert.ok(await j.followsWithin(8000));
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// f58b4f6: people who left stayed in everyone's partner list. And the
// Jam's lifecycle: the Host ending it, or being gone 30 s, ends it for all.
test('B15 presence follows people leaving, and the Host ends the Jam for all', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom('guest-leaves', 'host-ends', 'host-gone', 'host-back'), async (s, how) => {
    const j = await jam({ seed: s.seed, peers: Math.max(3, s.peers) });
    const guest = j.peers[1 + (s.who % (j.peers.length - 1))];
    if (how === 'guest-leaves') {
      await j.world.leave(guest);
      await j.world.run(3000);
      for (const q of j.peers.filter(q => q !== guest)) assert.equal(q.panel.jam.partners.length, j.peers.length - 2, `${q.label} still lists who left`);
    }
    if (how === 'host-ends') {
      await j.world.leave(j.host);
      await j.world.run(3000);
      for (const q of j.peers.slice(1)) assert.equal((await j.world.status(q)).status, 'ended', `${q.label} still in the Jam`);
    }
    if (how === 'host-gone' || how === 'host-back') {
      j.world.dropNetwork(j.host, 'clean', 200);
      // The host's own worker would reconnect; keep it away by stopping it.
      await j.world.run(100);
      j.host.worker.timers.dispose();
      j.host.worker = null;
      await j.world.run(how === 'host-gone' ? 33000 : 10000);
      for (const q of j.peers.slice(1)) assert.equal((await j.world.status(q)).status, how === 'host-gone' ? 'ended' : 'live', `${q.label} after the host was gone`);
    }
  }), { numRuns: RUNS });
});

// Found by the fuzzer: a half-open connection (frames vanish, the OS has not
// noticed) left a person out of the Jam for as long as the OS took, up to
// 15 min. The heartbeat reconnects within 20 s.
test('B23 a silently dead connection reconnects and catches up', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 0, max: 5000 }), async (s, actAt) => {
    const j = await jam({ seed: s.seed, peers: s.peers });
    const p = j.peers[s.who % s.peers];
    const other = j.peers[(s.who + 1) % s.peers];
    j.world.dropNetwork(p, 'silent'); // neither end ever notices on its own
    await j.world.run(actAt);
    j.world.click(other, 'play');
    j.world.queueMenu(p, j.world.songs.songs[9].videoId);
    await j.world.run(24000);
    assert.notEqual(p.ws.conn.dead, true, 'reconnected on a fresh socket');
    assert.ok(j.agreed(), 'caught up with what happened meanwhile');
    for (const q of j.peers) assert.equal(q.panel.jam.queue.length, 1, `${q.label} has the song added while cut off`);
  }), { numRuns: RUNS });
});

// Found by the fuzzer (z3 T3): a rejoin reset the version counter, so a
// person could issue two different writes with the same (v, by); a peer
// holding the first would ignore the second forever.
test('B24 no two different writes share a version, across rejoins and restarts', async () => {
  // The sharpest case first: a write made while cut off is lost; after the
  // rejoin the counter is one lower than that lost write, so the next press
  // would reuse its version.
  const steps = fc.oneof(fc.constant(['cut', 'play', 'rejoin', 'play']), fc.array(fc.constantFrom('play', 'next', 'rejoin', 'restart', 'cut'), { minLength: 2, maxLength: 8 }));
  await fc.assert(fc.asyncProperty(setup, steps, async (s, steps) => {
    const j = await jam({ seed: s.seed, peers: s.peers });
    const p = j.peers[1 + (s.who % (s.peers - 1))];
    const seen = new Map();
    const record = () => { for (const q of j.peers) { const pl = j.world.stored(q)?.state?.play; if (!pl) continue; const body = JSON.stringify(pl); const k = key(pl); assert.ok(!seen.has(k) || seen.get(k) === body, `two writes named ${k}`); seen.set(k, body); } };
    for (const step of steps) {
      if (step === 'play') j.world.click(p, 'play');
      if (step === 'next') j.world.click(p, 'next');
      if (step === 'rejoin') { await j.world.leave(p); await j.world.run(300); await j.world.join(p, j.code); await j.world.run(2000); }
      if (step === 'restart') await j.world.restartWorker(p, 200);
      if (step === 'cut') j.world.dropNetwork(p, 'silent');
      for (let i = 0; i < 20; i++) { await j.world.run(100); record(); }
    }
    await j.world.run(25000);
    record();
    assert.ok(j.agreed(), 'everyone ends on the same write');
  }), { numRuns: RUNS });
});

// Found by probing frame sizes: the whole state went in one frame; past
// ~140 queued songs it passed the relay's 64 KB limit and every later
// change, play and pause included, was silently dropped.
test('B25 a long queue still syncs, and so does everything after it', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 150, max: 320 }), async (seed, n) => {
    const j = await jam({ seed, peers: 3 });
    for (const sng of j.world.songs.songs) { sng.title = 'Hati-Hati di Jalan (Official Lyric Video) - Versi Akustik Live'; sng.author = 'Tulus, Raisa & Isyana Sarasvati'; }
    for (let i = 0; i < n; i++) { j.world.queueMenu(j.peers[i % 3], j.world.songs.songs[i % 12].videoId); if (i % 20 === 0) await j.world.run(100); }
    await j.world.run(4000);
    j.world.click(j.peers[2], 'play');
    await j.world.run(3000);
    assert.deepEqual(j.world.relay.log.dropped, [], 'no frame over the limit');
    for (const q of j.peers) assert.equal(q.panel.jam.queue.length, n, `${q.label} queue`);
    assert.ok(j.agreed() && await j.followsWithin(6000), 'the pause after it reached everyone');
  }), { numRuns: Math.max(3, Math.round(RUNS / 4)) });
});

// Found by z3 (T5): names merged by arrival order, so after someone rejoined
// under a new name, people could disagree on it.
test('B29 a new name after rejoining reaches everyone, and stays', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 0, max: 2000 }), async (s, gap) => {
    const j = await jam({ seed: s.seed, peers: Math.max(3, s.peers) });
    const p = j.peers[1 + (s.who % (j.peers.length - 1))];
    await j.world.leave(p);
    await j.world.run(gap);
    await j.world.join(p, j.code, 'New Name');
    await j.world.run(6000);
    j.world.click(j.host, 'play'); // more traffic after the rejoin
    await j.world.run(4000);
    const id = j.world.stored(p).session.peer;
    for (const q of j.peers) assert.equal(j.world.stored(q).state.names[id], 'New Name', `${q.label} shows another name`);
  }), { numRuns: RUNS });
});
