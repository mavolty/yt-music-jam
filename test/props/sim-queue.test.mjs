// The Jam queue: the songs in it are named, and people can reorder it by
// drag and drop (a `move`: put this item before that one, or last).
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 20);
const setup = fc.record({ seed: fc.integer({ min: 1, max: 1e9 }), peers: fc.integer({ min: 2, max: 5 }), who: fc.nat(4) });
const SURFACES = ['list', 'context', 'upnext', 'shelf', 'unlinked', 'bare'];
const ids = (j, p) => j.peers.length && p.panel.jam.queue.map(i => i.id);
// Paused, so no song ends and takes the queue's head while the test reorders.
const paused = async j => { j.world.panelIntent(j.host, { kind: 'pause' }); await j.world.run(1000); };
const stateQueue = (j, p) => Object.values(j.jamOf(p).items).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));

// Reported 2026-12-01: songs added with a right-click showed as "Unknown
// song". A right-click anchors YTM's menu to a floating point, not the row.
test('B32 a song added from any menu, by ⋮ or right-click, is named everywhere', async () => {
  await fc.assert(fc.asyncProperty(setup,
    fc.array(fc.tuple(fc.nat(4), fc.nat(11), fc.constantFrom(...SURFACES), fc.boolean()), { minLength: 1, maxLength: 8 }),
    fc.constantFrom(0, 0.3),
    async (s, adds, apiFail) => {
      const j = await jam({ seed: s.seed, peers: s.peers, tabs: Array.from({ length: s.peers }, () => ({ apiFail })) });
      await paused(j);
      for (const [who, n, how, next] of adds) {
        const p = j.peers[who % s.peers];
        const song = j.world.songs.songs[n];
        const before = new Set(Object.keys(j.jamOf(p).items));
        assert.equal(j.world.queueMenu(p, song.videoId, next, how), 'captured', `the ${how} menu went to the Jam`);
        const me = j.world.stored(p).session.peer;
        const mine = () => Object.values(j.jamOf(p).items).filter(i => !before.has(i.id) && i.by === me);
        await j.world.until(() => mine().length > 0, 3000);
        const added = mine();
        assert.equal(added.length, 1, `one item added from ${how}`);
        // A row on screen names the song at once, before any API call (and
        // its artist, unless the row does not link one).
        if (how !== 'bare') assert.equal(added[0].title, song.title, `named at once from ${how}`);
        if (how !== 'bare' && how !== 'unlinked') assert.equal(added[0].artist, song.author, `artist at once from ${how}`);
        if (how === 'unlinked') assert.equal(added[0].artist, '', 'an unlinked byline is not guessed');
        await j.world.run(150);
      }
      // YTM's API names the rest, even when it fails now and then.
      await j.world.run(240000);
      // The same song queued again the same way, after the first was named.
      const [who, n, how] = adds[0];
      j.world.queueMenu(j.peers[who % s.peers], j.world.songs.songs[n].videoId, false, how);
      await j.world.run(240000);
      for (const p of j.peers) {
        const q = stateQueue(j, p);
        assert.equal(q.length, adds.length + 1);
        for (const item of q) {
          const song = j.song(item.videoId);
          assert.deepEqual([item.title, item.artist], [song.title, song.author], `${p.label} names ${item.videoId}`);
        }
      }
      assert.deepEqual(j.errors(), []);
    }), { numRuns: RUNS });
});

// YouTube Music's API can fail (rate limits, a flaky network); a lookup is
// tried again, so the song is named once the API answers.
test('B32b a title lookup that fails at first is retried until it is named', async () => {
  // Songs 0 and 1 are on the players; their lyrics lookups also call the API.
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 1, max: 5 }), fc.integer({ min: 2, max: 11 }), async (s, failures, n) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: Array.from({ length: s.peers }, () => ({ apiFailFirst: failures })) });
    await paused(j);
    const song = j.world.songs.songs[n];
    j.world.queueMenu(j.peers[s.who % s.peers], song.videoId, false, 'bare');
    await j.world.run(300000);
    for (const p of j.peers) {
      const [item] = stateQueue(j, p);
      assert.deepEqual([item.title, item.artist], [song.title, song.author], `${p.label} names it after ${failures} failed calls`);
    }
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Moves made one at a time land exactly where they were dropped, for
// everyone, including into a gap made by earlier moves or by songs added at
// the same moment (equal orders).
test('B33 a queue reordered by drag and drop matches the drops, for everyone', async () => {
  await fc.assert(fc.asyncProperty(setup,
    fc.array(fc.tuple(fc.nat(4), fc.nat(11), fc.boolean()), { minLength: 2, maxLength: 8 }),
    fc.array(fc.record({ who: fc.nat(4), i: fc.nat(20), before: fc.option(fc.nat(20)) }), { minLength: 1, maxLength: 12 }),
    async (s, adds, moves) => {
      const j = await jam({ seed: s.seed, peers: s.peers });
      await paused(j);
      for (const [who, n, next] of adds) j.world.queueMenu(j.peers[who % s.peers], j.world.songs.songs[n].videoId, next);
      await j.world.run(3000);
      let model = ids(j, j.host);
      for (const m of moves) {
        const p = j.peers[m.who % s.peers];
        const id = model[m.i % model.length];
        const before = m.before === null ? null : model[m.before % model.length];
        j.world.panelIntent(p, { kind: 'move', id, before });
        if (before !== id) {
          const rest = model.filter(x => x !== id);
          rest.splice(before === null ? rest.length : rest.indexOf(before), 0, id);
          model = rest;
        }
        await j.world.run(2000);
        for (const r of j.peers) assert.deepEqual(ids(j, r), model, `${r.label} after moving ${id.slice(0, 4)} before ${before?.slice(0, 4)}`);
      }
      assert.deepEqual(j.errors(), []);
    }), { numRuns: RUNS });
});

// Dropping into the same gap over and over halves it each time; after about
// 50 halvings no number fits between the neighbours, and the queue renumbers.
test('B34 many drops into one gap still land where they were dropped', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 55, max: 70 }), async (s, times) => {
    const j = await jam({ seed: s.seed, peers: s.peers });
    await paused(j);
    for (let n = 0; n < 4; n++) j.world.queueMenu(j.peers[n % s.peers], j.world.songs.songs[n + 2].videoId);
    await j.world.run(3000);
    let model = ids(j, j.host);
    for (let k = 0; k < times; k++) {
      // The last song, dropped just before the one that went there last time.
      const id = model.at(-1);
      const before = model[1];
      j.world.panelIntent(j.peers[k % s.peers], { kind: 'move', id, before });
      const rest = model.filter(x => x !== id);
      rest.splice(rest.indexOf(before), 0, id);
      model = rest;
      await j.world.run(700);
    }
    await j.world.run(3000);
    for (const r of j.peers) assert.deepEqual(ids(j, r), model, r.label);
    for (const r of j.peers) for (const item of stateQueue(j, r)) assert.ok(Number.isFinite(item.order), 'orders stay numbers');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: Math.max(5, RUNS >> 2) });
});

// Two people dragging at once settle on one answer; a drag never brings back
// a song someone removed.
test('B35 concurrent drags agree, and a removal beats a drag', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.integer({ min: 0, max: 300 }), fc.boolean(), async (s, gap, remove) => {
    const j = await jam({ seed: s.seed, peers: Math.max(3, s.peers) });
    await paused(j);
    for (let n = 0; n < 5; n++) j.world.queueMenu(j.host, j.world.songs.songs[n + 2].videoId);
    await j.world.run(3000);
    const start = ids(j, j.host);
    const [a, b] = [j.peers[1], j.peers[2]];
    const x = start[2];
    j.world.panelIntent(a, remove ? { kind: 'remove', id: x } : { kind: 'move', id: x, before: start[0] });
    j.world.sim.after(gap, () => j.world.panelIntent(b, { kind: 'move', id: x, before: null }), 'test');
    await j.world.run(6000);
    const final = ids(j, j.host);
    for (const r of j.peers) assert.deepEqual(ids(j, r), final, `${r.label} agrees`);
    const others = start.filter(id => id !== x);
    assert.deepEqual(final.filter(id => id !== x), others, 'the others keep their order');
    if (remove) assert.ok(!final.includes(x), 'the removed song stays removed');
    else assert.ok(final[0] === x || final.at(-1) === x, 'x is where one of the two drops put it');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Found in review: items from a peer were merged as they came. One with a
// place that is not a number, a version near 1e20 or a key like "__proto__"
// could split the Jam or freeze every later change. Everyone now ignores
// such items alike; the Jam carries on.
async function sealFor(peer, code, message) {
  const c = peer.worker.context.crypto;
  const enc = new TextEncoder();
  const key = await c.subtle.importKey('raw', await c.subtle.digest('SHA-256', enc.encode(`ytm-jam:key:${code}`)), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const iv = c.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(message))));
  return JSON.stringify({ e: Buffer.concat([Buffer.from(iv), Buffer.from(body)]).toString('base64') });
}

test('B36 broken queue items from a peer are ignored alike, and the Jam carries on', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.subarray(['proto', 'id', 'order', 'version', 'title', 'reorder'], { minLength: 1 }), async (s, kinds) => {
    const j = await jam({ seed: s.seed, peers: Math.max(3, s.peers) });
    await paused(j);
    j.world.queueMenu(j.host, j.world.songs.songs[4].videoId);
    await j.world.run(2000);
    const real = ids(j, j.host)[0];
    const v = j.world.songs.songs[5].videoId;
    const bad = {
      proto: ['__proto__', { id: '__proto__', videoId: v, order: 1 }],
      id: ['b-key', { id: 'b-other', videoId: v, order: 1 }],
      order: ['b-order', { id: 'b-order', videoId: v, order: null, ov: 3, ow: 'z' }],
      version: ['b-version', { id: 'b-version', videoId: v, order: 2, ov: 1e20, ow: 'z' }],
      title: ['b-title', { id: 'b-title', videoId: v, order: 3, title: 42 }],
      reorder: [real, { ...j.jamOf(j.host).items[real], order: null, ov: 9, ow: 'z' }]
    };
    const items = { good: { id: 'good', videoId: v, order: 9, title: 'Fine', artist: 'Someone', art: '' } };
    for (const k of kinds) items[bad[k][0]] = bad[k][1];
    const sender = j.peers[1];
    sender.ws.send(await sealFor(sender, j.code, { t: 'state', state: { items } }));
    await j.world.run(3000);
    // The relay does not echo a frame to its sender; the others judge it.
    for (const r of j.peers) if (r !== sender) assert.deepEqual(ids(j, r), [real, 'good'], `${r.label} keeps the real item and the valid one only`);
    // Every later change still reaches everyone: two presses from one peer
    // (one that holds the valid item; the sender injected it without).
    const others = j.peers.filter(r => r !== sender);
    const p = others[s.who % others.length];
    for (const playing of [true, false]) {
      j.world.click(p, 'play');
      await j.world.run(3000);
      for (const r of j.peers) assert.equal(j.play(r).playing, playing, `${r.label} follows press ${playing ? 'play' : 'pause'}`);
    }
    for (const r of j.peers) assert.deepEqual(ids(j, r), [real, 'good'], `${r.label} holds the same queue once states went round`);
    j.world.panelIntent(p, { kind: 'move', id: 'good', before: real });
    await j.world.run(3000);
    for (const r of j.peers) assert.deepEqual(ids(j, r), ['good', real], `${r.label} follows a drag after`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});
