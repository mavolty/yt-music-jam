// Every input bug fixed so far, as a property over random Jams (both player
// bars, 2-4 people, random clocks and networks), run against the real
// extension code in the simulator (test/sim). Node: --experimental-vm-modules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 25);
const variantArb = fc.constantFrom('classic', 'miniplayer');
const setup = fc.record({ seed: fc.integer({ min: 1, max: 1e9 }), peers: fc.integer({ min: 2, max: 4 }), variants: fc.array(variantArb, { minLength: 4, maxLength: 4 }), who: fc.nat(3) });
const tabsOf = s => s.variants.map(variant => ({ variant }));

// 7958433: the miniplayer's controls were not captured, so a Guest's click
// went to YouTube Music and the Jam snapped it back.
test('B01 every player bar control acts for the whole Jam', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom('play', 'next', 'prev', 'back', 'forward'), async (s, control) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabsOf(s) });
    const p = j.peers[s.who % s.peers];
    if (control === 'back' || control === 'forward') { j.world.scrub(p, j.song(j.play(p).videoId).duration / 2); await j.world.run(3000); }
    if (control === 'prev') await j.world.run(4000); // past the first 3 s: Previous restarts
    const before = j.play(p);
    const posBefore = j.pos(p);
    const result = j.world.click(p, control);
    if (result === false) return; // this bar has no such button
    assert.equal(result, 'captured', `${control} on ${p.tab.opts.variant} reached YouTube Music directly`);
    await j.world.run(6000);
    assert.ok(j.agreed(), 'everyone holds the same Now playing');
    const after = j.play(p);
    if (control === 'play') assert.equal(after.playing, !before.playing);
    if (control === 'next') assert.notEqual(after.videoId, before.videoId);
    if (control === 'prev') assert.ok(after.videoId === before.videoId && j.pos(p) < 7, 'Previous after 3 s restarts the song');
    const ran = before.playing ? 6 : 0;
    if (control === 'back') assert.ok(Math.abs(j.pos(p) - (Math.max(0, posBefore - 10) + ran)) < 1.5, `back: ${posBefore} -> ${j.pos(p)}`);
    if (control === 'forward') assert.ok(after.videoId !== before.videoId || Math.abs(j.pos(p) - (Math.min(posBefore + 30, j.song(after.videoId).duration - 1) + ran)) < 1.5, `forward: ${posBefore} -> ${j.pos(p)}`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// 7958433: the miniplayer's progress <input> keeps focus after a click; the
// shortcuts must still work while it has it.
test('B02 shortcuts work while the progress bar has focus', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom(' ', 'j', 'k'), async (s, key) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabsOf(s) });
    const p = j.peers[s.who % s.peers];
    await j.world.run(4000);
    const before = j.play(p);
    const result = j.world.key(p, key, { origin: p.tab.input.progressNode() });
    assert.equal(result, 'captured');
    await j.world.run(6000);
    assert.ok(j.agreed());
    const after = j.play(p);
    assert.notEqual(`${after.v}|${after.by}`, `${before.v}|${before.by}`, 'the shortcut changed the Jam');
  }), { numRuns: RUNS });
});

// 7958433: an empty slider value read as 0 and sent everyone to the start.
test('B03 a progress bar change with no value seeks nowhere', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom('', 'abc', 'NaN'), async (s, value) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabsOf(s) });
    const p = j.peers[s.who % s.peers];
    const before = j.play(p);
    const intents = p.intents.length;
    j.world.scrub(p, value);
    await j.world.run(3000);
    assert.deepEqual(p.intents.slice(intents).filter(r => r.intent.kind === 'seek'), []);
    assert.equal(`${j.play(p).v}|${j.play(p).by}`, `${before.v}|${before.by}`);
  }), { numRuns: RUNS });
});

// 7958433: button and keyboard seeks went past the end, and the player
// re-seeked every tick.
test('B04 button and keyboard seeks stay inside the song', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.oneof(fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0.9, max: 1, noNaN: true })), fc.constantFrom(['click', 'forward'], ['click', 'back'], ['key', 'l'], ['shift', 'ArrowRight'], ['shift', 'ArrowLeft'], ['media', 'seekforward'], ['media', 'seekbackward']), async (s, frac, [how, what]) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabsOf(s) });
    const p = j.peers[s.who % s.peers];
    const song = j.song(j.play(p).videoId);
    j.world.scrub(p, frac * song.duration);
    await j.world.run(2500);
    const n = p.intents.length;
    if (how === 'click') j.world.click(p, what);
    else if (how === 'key') j.world.key(p, what);
    else if (how === 'shift') j.world.key(p, what, { shiftKey: true });
    else j.world.mediaKey(p, what);
    await j.world.run(200);
    for (const { intent } of p.intents.slice(n)) {
      if (intent.kind !== 'seek') continue;
      assert.ok(Number.isFinite(intent.pos) && intent.pos >= 0 && intent.pos <= song.duration - 1 + 1e-6, `seek to ${intent.pos} of ${song.duration}`);
    }
  }), { numRuns: RUNS });
});

// 7958433 and the chat review: keys typed in the Jam panel (the chat box, a
// Send button) paused or skipped the Jam.
test('B05 keys typed in the Jam panel never touch playback', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.array(fc.tuple(fc.constantFrom(' ', 'j', 'k', 'l', ';', 'N', 'P', 'Enter', 'a'), fc.constantFrom('input', 'button')), { minLength: 1, maxLength: 12 }), async (s, keys) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabsOf(s) });
    const p = j.peers[s.who % s.peers];
    const before = j.play(p);
    const n = p.intents.length;
    for (const [k, on] of keys) { j.world.panelKey(p, k, on); await j.world.run(50); }
    await j.world.run(2000);
    assert.equal(p.intents.length, n, 'no intent from panel typing');
    assert.equal(`${j.play(p).v}|${j.play(p).by}`, `${before.v}|${before.by}`);
    assert.ok(j.following(), 'players untouched');
  }), { numRuns: RUNS });
});

// 0.1.3: duplicate pointer/keyboard activation and delayed native callbacks
// turned one press into several commands.
test('B12 one press is one command', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom(['click', 'play'], ['click', 'next'], ['click', 'prev'], ['key', ' '], ['key', 'j'], ['media', 'pause'], ['media', 'nexttrack']), async (s, [how, what]) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabsOf(s) });
    const p = j.peers[s.who % s.peers];
    const n = p.intents.length;
    const r = how === 'click' ? j.world.click(p, what) : how === 'key' ? j.world.key(p, what) : j.world.mediaKey(p, what);
    if (r === false) return;
    await j.world.run(1500);
    const mine = p.intents.slice(n).filter(x => !['ended', 'song', 'meta'].includes(x.intent.kind));
    assert.equal(mine.length, 1, JSON.stringify(mine.map(x => x.intent)));
  }), { numRuns: RUNS });
});

// Found by z3 (T8 note): a media-session seek without a time became NaN and
// broke every tick of the sync loop.
test('B28 a seek without a finite time is ignored', async () => {
  await fc.assert(fc.asyncProperty(setup, fc.constantFrom(undefined, NaN, Infinity, null, 'x'), async (s, seekTime) => {
    const j = await jam({ seed: s.seed, peers: s.peers, tabs: tabsOf(s) });
    const p = j.peers[s.who % s.peers];
    j.world.mediaKey(p, 'seekto', { seekTime });
    await j.world.run(4000);
    for (const q of j.peers) assert.ok(Number.isFinite(j.play(q).pos), `pos ${j.play(q).pos}`);
    assert.deepEqual(j.errors(), []);
    assert.ok(j.following());
  }), { numRuns: RUNS });
});
