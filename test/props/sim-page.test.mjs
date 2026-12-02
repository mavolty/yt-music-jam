// Page follow & scrub machines (M1, extension/page.js): every candidate bug
// checked empirically against the simulator before conversion, then kept as a
// regression property.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';
import { createWorld } from '../sim/world.mjs';

const RUNS = Number(process.env.RUNS || 20);

// Explorer-confirmed: blockedFor was never cleared when the Jam target went
// away, so a tab Chrome blocks from autoplaying never showed the "press play"
// hint again after leaving and rejoining the same Jam on the same write (and
// stuck was left dirty too, firing immediately instead of after 4 s).
test('B60 a blocked tab shows the press-play hint again after leaving and rejoining on the same write', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('classic', 'miniplayer'), async (seed, variant) => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ variant, stallRate: 0 }, { variant, stallRate: 0, strictAutoplay: true }]
    });
    const blocked = j.guests[0];
    await j.world.run(5500);
    const first = blocked.panel.toasts.filter(t => /not starting/.test(t.text));
    assert.equal(first.length, 1, `expected 1 toast on first join, got ${first.length}`);
    // Leave and rejoin the same Jam while nobody changes the write.
    const write = `${j.play(j.host).v}|${j.play(j.host).by}`;
    await j.world.leave(blocked);
    await j.world.run(500);
    const before = blocked.panel.toasts.length;
    await j.world.join(blocked, j.code);
    // Must not fire instantaneously from a stale stuck timer; waits ~4 s.
    await j.world.run(1500);
    assert.equal(blocked.panel.toasts.slice(before).filter(t => /not starting/.test(t.text)).length, 0, 'toast fired too soon after rejoin');
    await j.world.run(5000);
    assert.equal(`${j.play(j.host).v}|${j.play(j.host).by}`, write, 'same write throughout');
    const second = blocked.panel.toasts.slice(before).filter(t => /not starting/.test(t.text));
    assert.equal(second.length, 1, `expected 1 toast after rejoin on the same write, got ${second.length}`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Pause and start-barrier seeks target `target.pos` (without seekLead), yet
// seek() unconditionally marked settled=false, so startup/barrier lag fed
// seekLead learning and dragged it off target.
test('B61 seeks while paused or at the start barrier never feed seek-lead learning', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('paused', 'barrier'), async (seed, how) => {
    // seekDelay 150 ms > lead 120 ms by 30 ms: small enough to stay inside the
    // 0.08 s catch-up seek threshold (so no catch-up seek runs), large enough
    // that a stale settled=false would shift seekLead on the first playing tick.
    const j = await jam({
      seed, peers: 2,
      tabs: [
        { stallRate: 0, seekDelay: [150, 150], navDelay: [40, 40], loadDelay: [80, 80] },
        { stallRate: 0, seekDelay: [150, 150], navDelay: [40, 40], loadDelay: [80, 80] }
      ]
    });
    const peer = j.host; // 0 ms delivery from its own worker: always hits the barrier
    await j.world.run(4000);
    const song = j.song(j.play(peer).videoId);
    const before = peer.tab.context.__jamDebug?.seekLead;
    assert.ok(Number.isFinite(before), 'seekLead initialized');
    const mcBefore = peer.tab.mcTicks;
    // Real input on the host's player bar: Pause, a progress-bar seek, Play.
    if (how === 'paused') {
      j.world.click(peer, 'play');
      await j.world.run(600);
      j.world.scrub(peer, Math.min(20, song.duration / 2));
      await j.world.run(60);
      j.world.click(peer, 'play');
      await j.world.run(900);
    } else {
      j.world.scrub(peer, Math.min(25, song.duration / 2));
      await j.world.run(900);
      assert.ok(peer.tab.mcTicks > mcBefore, 'actually entered the start barrier');
    }
    const after = peer.tab.context.__jamDebug?.seekLead;
    assert.equal(after, before, `${how} seek changed seekLead from ${before} to ${after}`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Leaving or ending Jam A did not clear `picks` (or refresh `lastId` on
// joining Jam B): a song clicked right before leaving Jam A hijacked Jam B,
// whether the navigation landed before or after joining Jam B.
test('B62 a song picked right before leaving one Jam cannot hijack the next Jam', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('host-ends', 'guest-leaves'), fc.constantFrom('before', 'after'), async (seed, how, when) => {
    const world = await createWorld({
      seed, peers: 3,
      tabs: [{ stallRate: 0 }, { stallRate: 0, navDelay: [when === 'after' ? 900 : 400, when === 'after' ? 900 : 400] }, { stallRate: 0 }]
    });
    const [hostA, guest, hostB] = world.peers;
    const song1 = world.songs.songs[1].videoId;
    const songB = when === 'after' ? song1 : world.songs.songs[3].videoId;
    const song5 = world.songs.songs[5].videoId;
    const { code: codeA } = await world.start(hostA, 'Host A');
    world.pick(hostA, song1);
    const { code: codeB } = await world.start(hostB, 'Host B');
    world.pick(hostB, songB);
    await world.run(2500);
    await world.join(guest, codeA);
    await world.run(3000);
    // Guest clicks song 5 in Jam A, then Jam A ends / Guest leaves before nav lands.
    world.pick(guest, song5);
    await world.run(50);
    await world.leave(how === 'host-ends' ? hostA : guest);
    if (when === 'before') {
      await world.run(600); // song 5 lands while Guest is outside any Jam
      assert.equal(world.player(guest).videoId, song5, 'song 5 landed outside Jam');
    } else {
      await world.run(50); // still in flight while Guest joins Jam B
    }
    await world.join(guest, codeB);
    await world.run(4000);
    assert.equal(world.stored(hostB).state.play.videoId, songB, `Jam B was hijacked to ${world.stored(hostB).state.play.videoId}`);
    assert.equal(world.player(guest).videoId, songB, 'Guest follows Jam B');
    assert.deepEqual(world.sim.errors, []);
  }), { numRuns: RUNS });
});

// Leaving a Jam mid-load did not clear `loading`: picking another song outside
// the Jam and rejoining within 6 s suppressed loading the Jam's song for ~5 s.
test('B63 leaving mid-load and rejoining reloads the Jam song right away', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ stallRate: 0 }, { stallRate: 0, navDelay: [400, 400] }]
    });
    const guest = j.guests[0];
    const song2 = j.world.songs.songs[2].videoId;
    const song5 = j.world.songs.songs[5].videoId;
    // Host switches to song 2; Guest starts loading song 2, then leaves mid-nav.
    j.world.pick(j.host, song2);
    await j.world.until(() => guest.tab.calls.some(c => c.call === 'navigate' && c.videoId === song2), 3000);
    await j.world.run(50);
    await j.world.leave(guest);
    j.world.pick(guest, song5); // cancels song 2 outside the Jam
    await j.world.run(700);
    assert.equal(j.world.player(guest).videoId, song5, 'Guest is on song 5 outside Jam');
    const callsBefore = guest.tab.calls.length;
    await j.world.join(guest, j.code);
    await j.world.run(1200);
    const reloaded = guest.tab.calls.slice(callsBefore).some(c => c.call === 'navigate' && c.videoId === song2);
    assert.ok(reloaded, 'stale loading guard suppressed reload after rejoin');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// When the session answers a reported song with a different target (e.g. the
// Host's YTM autonavs while the Jam queue has a song waiting), stale `reported`
// suppressed loading the session's target for 2 full seconds.
test('B64 a newer target supersedes a reported song immediately', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ autoplayOn: true, hidden: true, stallRate: 0, navDelay: [40, 40], loadDelay: [80, 80] }, { stallRate: 0 }]
    });
    const queued = j.world.songs.songs[5].videoId;
    j.world.queueMenu(j.guests[0], queued);
    await j.world.run(2000);
    const autoSong = j.world.songs.next(j.play(j.host).videoId);
    assert.notEqual(autoSong, queued);
    // YTM autonavs on the Host while the queue has `queued`.
    j.host.tab.navigate(autoSong, 0, 'autonav');
    const switched = await j.world.until(() => j.host.panel.target?.videoId === queued, 4000);
    assert.ok(switched, 'session popped the queued song');
    const at = j.world.sim.now;
    await j.world.run(300);
    const navs = j.host.tab.calls.filter(c => c.call === 'navigate' && c.videoId === queued && c.at >= at - 5);
    assert.ok(navs.length >= 1, `Host stalled instead of loading ${queued} immediately after target arrived`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// togglePlay checked `v?.paused`: when <video> had not mounted yet (v === null)
// while the Jam was playing, v?.paused was undefined (falsy), so clicking Play
// sent Pause to everyone.
test('B65 clicking Play before the video element mounts never pauses a playing Jam', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.boolean(), async (seed, playing) => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ stallRate: 0 }, { stallRate: 0, noVideo: true }]
    });
    const guest = j.guests[0];
    if (!playing) {
      j.world.panelIntent(j.host, { kind: 'pause' });
      await j.world.run(1500);
    }
    assert.equal(j.play(j.host).playing, playing);
    j.world.click(guest, 'play');
    await j.world.run(1500);
    assert.equal(j.play(j.host).playing, true, playing ? 'clicking Play with no <video> paused everyone' : 'clicking Play on paused Jam failed to start');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// pointercancel on the progress bar (or the Jam ending mid-drag) left
// `scrubbing = true` forever, halting reconcile() permanently.
test('B66 pointercancel or target clearing mid-drag does not freeze sync forever', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('cancel', 'end-mid-drag'), fc.constantFrom('classic', 'miniplayer'), async (seed, how, variant) => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ variant, stallRate: 0 }, { variant, stallRate: 0 }]
    });
    const guest = j.guests[0];
    const song = j.song(j.play(j.host).videoId);
    j.world.scrub(j.host, Math.min(30, song.duration / 2));
    await j.world.run(2500);
    const node = j.world.scrubDown(guest, 2);
    if (how === 'cancel') {
      j.world.scrubCancel(guest, node);
    } else {
      await j.world.leave(j.host); // ends Jam -> sends target: null to guest
      await j.world.run(200);
      j.world.scrubChange(guest, node, 2); // change while outside Jam, no pointerup
      const { code } = await j.world.start(j.host);
      j.world.pick(j.host, song.videoId);
      await j.world.run(500);
      j.world.scrub(j.host, Math.min(30, song.duration / 2));
      await j.world.join(guest, code);
    }
    await j.world.run(2000);
    j.world.panelIntent(j.host, { kind: 'pause' });
    await j.world.run(2500);
    assert.equal(j.world.player(guest).paused, true, `reconcile stayed frozen after ${how}`);
    assert.ok(Math.abs(j.world.player(guest).time - j.play(guest).pos) < 1, `player stayed at ${j.world.player(guest).time} instead of ${j.play(guest).pos}`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Starting a second progress-bar drag within 400 ms of releasing the first
// let the first drag's timeout clear `scrubbing` mid-drag, snapping the video
// back while the pointer was still down.
test('B67 an earlier drag timeout never cancels a second drag in progress', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('classic', 'miniplayer'), async (seed, variant) => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ variant, stallRate: 0 }, { variant, stallRate: 0 }]
    });
    const guest = j.guests[0];
    const song = j.song(j.play(j.host).videoId);
    const mid = Math.min(30, song.duration / 2);
    j.world.scrub(j.host, mid);
    await j.world.run(2500);
    // Drag 1: down and up with no change event (arms the 400 ms settle timer).
    const n1 = j.world.scrubDown(guest, mid);
    j.world.scrubUp(guest, n1);
    await j.world.run(150);
    // Drag 2: down to 3 s, held past Drag 1's 400 ms timer.
    const n2 = j.world.scrubDown(guest, 3);
    await j.world.run(450);
    assert.ok(j.world.player(guest).time < 10, `first drag timeout snapped video back to ${j.world.player(guest).time.toFixed(1)} s mid-drag`);
    // Release & commit Drag 2.
    j.world.scrubUp(guest, n2);
    j.world.scrubChange(guest, n2, 3);
    await j.world.run(2500);
    assert.ok(j.pos(j.host) < 10, 'second drag committed');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Leaving the start barrier early (pause, leave, or switching song) never
// cleared startTarget, so the MessageChannel kept spinning at 500 Hz until
// the old barrier instant passed.
test('B68 leaving the start barrier stops the MessageChannel spin immediately', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('pause', 'leave', 'song'), async (seed, how) => {
    const j = await jam({
      seed, peers: 2,
      tabs: [
        { stallRate: 0, navDelay: [20, 20], loadDelay: [20, 20] },
        { stallRate: 0, navDelay: [20, 20], loadDelay: [20, 20] }
      ]
    });
    const guest = j.guests[0];
    // Pick a new song (SONG_LEAD = 700 ms): Guest loads in ~40 ms and enters the barrier.
    j.world.pick(j.host, j.world.songs.songs[3].videoId);
    const entered = await j.world.until(() => guest.tab.mcTicks > 0 && j.world.player(guest).videoId === j.world.songs.songs[3].videoId, 2000);
    assert.ok(entered, 'Guest entered the start barrier');
    const beforeLeave = guest.tab.mcTicks;
    if (how === 'pause') {
      j.world.panelIntent(j.host, { kind: 'pause' });
      assert.ok(await j.world.until(() => guest.panel.target && !guest.panel.target.playing, 500), 'pause reached guest');
    } else if (how === 'leave') {
      await j.world.leave(guest);
      assert.ok(await j.world.until(() => guest.panel.target === null, 500), 'leave cleared guest target');
    } else {
      guest.tab.setOpt('navDelay', [800, 800]);
      const song4 = j.world.songs.songs[4].videoId;
      j.world.pick(j.host, song4);
      assert.ok(await j.world.until(() => guest.panel.target?.videoId === song4, 500), 'new song reached guest');
    }
    const afterExit = guest.tab.mcTicks;
    await j.world.run(500);
    const leaked = guest.tab.mcTicks - afterExit;
    assert.ok(leaked <= 2, `MessageChannel kept spinning (${leaked} ticks after ${how}, ${beforeLeave} before)`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Leaving a Jam must clear the page's target so player bar clicks go back to
// YouTube Music natively and reconcile() stops overriding local navigation.
test('B69 leaving a Jam releases the player back to YouTube Music', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('classic', 'miniplayer'), async (seed, variant) => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ variant, stallRate: 0 }, { variant, stallRate: 0 }]
    });
    const guest = j.guests[0];
    await j.world.leave(guest);
    await j.world.run(500);
    assert.equal(guest.panel.target, null, 'target was cleared on leave');
    assert.equal(j.world.click(guest, 'play'), 'native', 'play click went natively to YTM after leave');
    const localSong = j.world.songs.songs[6].videoId;
    j.world.pick(guest, localSong);
    await j.world.run(2500);
    assert.equal(j.world.player(guest).videoId, localSong, 'page.js did not snap back to the old Jam song');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Found in review of the follow machine: Pause was sent only from the
// `playing` and `seeking` phases, so a press while the song was still
// starting (YTM seeking to the start, buffering) did nothing although the
// button showed Pause. The button shows Pause exactly when the video plays;
// pressing it then pauses everyone.
test('B70 Play/Pause on a player that is playing pauses everyone, in any phase', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 2, max: 4 }), fc.nat(3), fc.integer({ min: 0, max: 1500 }), async (seed, n, who, delay) => {
    const j = await jam({ seed, peers: n });
    const p = j.peers[who % n];
    j.world.pick(j.host, j.world.songs.songs[3].videoId);
    await j.world.until(() => j.play(p)?.videoId === j.world.songs.songs[3].videoId, 5000);
    await j.world.run(delay);
    if (j.world.player(p).paused || !j.play(p).playing) return; // the button shows Play: B21/B31 cover it
    j.world.click(p, 'play');
    await j.world.run(3000);
    for (const r of j.peers) assert.equal(j.play(r).playing, false, `${r.label}: the press on ${p.label} paused the Jam`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: Math.max(RUNS, 60) });
});

// Found in review: B89 fixed the player bar's Play/Pause, but the OS media
// keys still sent the old song's position while a new song was loading.
test('B71 media keys never send the old song position while a new song loads', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('pause', 'play'), fc.double({ min: 0.4, max: 0.65, noNaN: true }), async (seed, mode, frac) => {
    const j = await jam({ seed, peers: 2, tabs: [{ stallRate: 0, navDelay: [40, 40] }, { stallRate: 0, navDelay: [40, 40] }] });
    const [host, guest] = j.peers;
    const song1 = j.play(host).videoId;
    const song2 = j.world.songs.songs[3].videoId;
    const oldPos = Math.floor(j.song(song1).duration * frac);
    j.world.scrub(host, oldPos);
    assert.ok(await j.world.until(() => j.world.player(guest).videoId === song1 && j.world.player(guest).time >= oldPos - 1 && !j.world.player(guest).paused, 6000), 'guest playing song 1');
    guest.tab.setOpt('navDelay', [3000, 3000]);
    j.world.pick(host, song2);
    if (mode === 'play') {
      await j.world.run(300);
      j.world.panelIntent(host, { kind: 'pause', pos: 0 }); // setup: the Jam paused near song 2's start
    }
    assert.ok(await j.world.until(() => guest.panel.target?.videoId === song2 && guest.panel.target.playing === (mode === 'pause'), 2000), 'guest has song 2 as its target');
    assert.equal(j.world.player(guest).videoId, song1, 'guest video still on song 1');
    j.world.mediaKey(guest, mode);
    await j.world.run(1000);
    const play = j.play(host);
    assert.equal(play.videoId, song2);
    assert.equal(play.playing, mode === 'play');
    assert.ok(play.pos < Math.min(10, oldPos - 5), `old song's position (${play.pos.toFixed(1)} s) leaked onto the new song`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});
