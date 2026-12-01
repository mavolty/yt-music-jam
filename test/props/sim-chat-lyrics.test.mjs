// Chat and lyrics: the bugs fixed in their reviews, as properties over
// random Jams in the simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 20);
const setup = fc.record({ seed: fc.integer({ min: 1, max: 1e9 }), peers: fc.integer({ min: 2, max: 5 }), who: fc.nat(4) });
const text = fc.oneof(fc.string({ minLength: 1, maxLength: 60 }), fc.constantFrom('Halo 👋', 'lagu ini enak banget 🎶', 'x'.repeat(500)));

// Chat review: history reaches whoever joins late, the newest 200 are kept
// identically everywhere, and nothing invalid is sent.
test('B16 chat history reaches late joiners, and everyone keeps the same newest 200', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.array(fc.tuple(fc.nat(4), text), { minLength: 1, maxLength: 30 }), fc.integer({ min: 0, max: 230 }), async (s, msgs, bulk) => {
    const j = await jam({ seed: s.seed, peers: s.peers });
    const late = j.peers.at(-1);
    await j.world.leave(late);
    await j.world.run(500);
    const sent = [];
    for (const [n, [who, raw]] of msgs.entries()) {
      const p = j.peers[who % (s.peers - 1)];
      const t = raw.trim() ? `${raw.slice(0, 490)} #${n}` : raw; // unique, so order can be checked by text
      j.world.chat(p, t);
      if (t.trim()) sent.push({ by: p.label, text: t.trim() });
      await j.world.run(50);
    }
    for (let i = 0; i < bulk; i++) { j.world.chat(j.host, `bulk ${i}`); sent.push({ by: j.host.label, text: `bulk ${i}` }); await j.world.run(50); }
    j.world.chat(j.host, '   '); // blank: never sent
    j.world.chat(j.host, 'y'.repeat(501)); // too long: never sent
    await j.world.run(3000);
    await j.world.join(late, j.code);
    await j.world.run(5000);
    const want = sent.slice(-200);
    const lists = j.peers.map(q => q.panel.chat.map(m => m.text));
    for (const [i, q] of j.peers.entries()) {
      assert.deepEqual(lists[i], lists[0], `${q.label} holds the same list as ${j.peers[0].label}`);
      assert.deepEqual([...lists[i]].sort(), want.map(m => m.text).sort(), `${q.label} keeps exactly the newest ${want.length}`);
    }
    // Each sender's messages stay in the order they were sent.
    for (const label of new Set(want.map(m => m.by))) {
      const mine = want.filter(m => m.by === label).map(m => m.text);
      const shown = j.peers[0].panel.chat.filter(m => mine.includes(m.text)).map(m => m.text);
      assert.deepEqual(shown, mine, `${label}'s messages out of order`);
    }
  }), {
    numRuns: RUNS,
    // The clock estimate stepped back 51 ms between two of the host's
    // messages 50 ms apart, and they swapped places.
    examples: [[{ seed: 135849907, peers: 2, who: 0 }, [[0, ' ']], 181]]
  });
});

const lrclib = mode => (url, init, peer) => {
  if (!url.startsWith('https://lrclib.net/')) return null;
  if (mode === 'none') return { ok: false, status: 404, json: async () => null };
  if (mode === 'rate') return { ok: false, status: 429, json: async () => null };
  if (mode === 'error') throw new TypeError('Failed to fetch');
  if (mode === 'hang') return 'hang';
  if (mode === 'garbage') return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
  return { ok: true, status: 200, json: async () => [{ id: 1, trackName: 'x', artistName: 'y', duration: 9999, syncedLyrics: '[00:01.00]hello\n[00:05.00]world', plainLyrics: 'hello\nworld', instrumental: false }] };
};

// Lyrics review: "loading" forever when every source failed, a rate-limited
// answer cached for good, and timeouts.
test('B18 lyrics never stay loading, and a rate-limited miss is retried later', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom('none', 'rate', 'error', 'hang', 'garbage', 'synced'), async (s, mode) => {
    const j = await jam({ seed: s.seed, peers: s.peers, fetchImpl: lrclib(mode) });
    const p = j.peers[s.who % s.peers];
    const songId = j.world.songs.songs[6].videoId;
    j.world.pick(p, songId);
    const ready = await j.world.until(() => j.peers.every(q => q.panel.lyrics?.videoId === songId && q.panel.lyrics.status === 'ready'), 45000);
    assert.ok(ready, JSON.stringify(j.peers.map(q => q.panel.lyrics && { id: q.panel.lyrics.videoId, status: q.panel.lyrics.status })));
    for (const q of j.peers) {
      if (mode === 'synced') assert.equal(q.panel.lyrics.kind, 'synced', `${q.label} got ${q.panel.lyrics.kind}`);
      else assert.ok(['none', 'plain'].includes(q.panel.lyrics.kind));
    }
    if (mode === 'rate') {
      const before = p.fetches.filter(u => u.includes('lrclib')).length;
      j.world.pick(p, j.world.songs.songs[8].videoId);
      await j.world.run(15000);
      j.world.pick(p, songId);
      await j.world.run(20000);
      assert.ok(p.fetches.filter(u => u.includes('lrclib')).length > before + 1, 'asked LRCLIB again for the rate-limited song');
    }
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});
