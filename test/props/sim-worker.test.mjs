// The service worker's machines: the session/connection lifecycle (M2), the
// end of a song (M4), lyrics per song (M5) and the background's update check
// (M7). Every bug fixed here as a property in the simulator; refuted
// candidates are listed in the work report, not here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 20);

// ---------- M2: the session lifecycle ----------

// The popup's "Done" (dismiss) sent while the Jam was live cleared the
// session but left the socket, the heartbeat and the stored copy in place:
// partners kept a ghost host until the relay's 30 s grace, and a worker
// restart resurrected the dismissed Jam from chrome.storage.session.
test('B45 dismissing a live Jam is a proper leave for everyone', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 3, max: 5 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    const room = j.world.relay.rooms.get(j.world.stored(j.guests[0])?.session?.roomId);
    j.world.popup(j.host, { type: 'dismiss' });
    await j.world.run(2000);
    assert.equal(j.host.ws?.readyState ?? 3, 3, 'the socket is closed');
    assert.equal(j.world.stored(j.host), null, 'nothing stored to resurrect');
    for (const q of j.peers.slice(1)) assert.equal((await j.world.status(q)).status, 'ended', `${q.label} was left in a Jam with a ghost host`);
    assert.equal(room.sockets.size, 0, 'the relay room holds no zombie socket');
    // And it stays dismissed across a worker restart.
    await j.world.restartWorker(j.host, 200);
    await j.world.run(2000);
    assert.equal((await j.world.status(j.host)).status, 'idle', 'the dismissed Jam came back after a restart');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// begin() replaced a live Jam via leave(false), which neither announces the
// end to the old room nor closes its socket: partners of the old Jam waited
// out the relay's 30 s host grace for a host who had already moved on.
test('B46 starting or joining another Jam ends the old one for its partners now', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 3, max: 4 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    await j.world.run(1000);
    // The host starts a brand-new Jam without ending the first.
    j.world.popup(j.host, { type: 'start', name: 'Host' });
    await j.world.run(3000);
    for (const q of j.peers.slice(1)) assert.equal((await j.world.status(q)).status, 'ended', `${q.label} waited for the host grace`);
    const second = await j.world.status(j.host);
    assert.equal(second.status, 'live', 'the host is in the new Jam');
    assert.notEqual(second.code, j.code, 'it is a different Jam');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// The popup's status probe was answered before the worker had restored the
// Jam, so a popup opened right after a worker restart showed "start a Jam"
// for a moment - and a click there raced the restoration.
test('B47 a popup asking during the restore window hears the restored Jam', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 2, max: 4 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    const p = j.guests[0];
    const oldCode = j.world.stored(p)?.session?.code;
    p.worker.timers.dispose();
    p.worker = null;
    const down = 200;
    let reply = null;
    await j.world.restartWorker(p, down, { ms: down + 1, fn: () => { j.world.popup(p, { type: 'status-probe' }).then(r => { reply = r; }); } });
    await j.world.run(3000);
    assert.ok(reply, 'the probe was answered');
    assert.notEqual(reply.status, 'idle', `the popup heard ${JSON.stringify(reply)} for a Jam that was coming back`);
    assert.equal(reply.code, oldCode);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// ---------- M4: the end of a song ----------

// The 4 s wait for YTM's autoplay read only the play register: a song
// someone queued during the wait was ignored and the Jam stopped at 0:00
// with the queue still full.
test('B48 a song queued during the autoplay wait is played, not stopped', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 2, max: 4 }), fc.integer({ min: 100, max: 1800 }), async (seed, n, queueAt) => {
    const j = await jam({ seed, peers: n, tabs: [ { autoplayOn: false }, ...Array.from({ length: n - 1 }, () => ({})) ] });
    const song = j.song(j.play(j.host).videoId);
    j.world.scrub(j.host, song.duration - 0.2);
    await j.world.run(2000); // the song ended; the worker asked YTM and waits 4 s
    const queued = j.world.songs.songs[7].videoId;
    j.world.sim.after(queueAt, () => j.world.queueMenu(j.guests[0], queued), 'test');
    await j.world.run(10000);
    const play = j.play(j.host);
    assert.equal(play.videoId, queued, `the queued song should play, the Jam is on ${play.videoId}@${play.pos}`);
    assert.ok(play.playing, 'the Jam stopped instead of playing the queue');
    assert.ok(await j.followsWithin(6000));
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// The flaky B22 counterexample, pinned to its deterministic corner: the
// song ends by itself while the Jam's expected position still trails it (the
// start lead), the native next resets YTM to an unstarted 0:00, and the
// page's unstarted-player kick ghost-restarts the old song from 0:00 - so
// the button shows Pause and the host's Play pauses the Jam at 0:00
// instead of restarting it for everyone.
test('B49 Play after a natural end restarts the song for everyone', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 2, max: 4 }), async (seed, n) => {
    const j = await jam({
      seed, peers: n,
      tabs: Array.from({ length: n }, (_, i) => ({ autoplayOn: i === 0 ? false : true, nothingNext: 'reset', loadDelay: [1400, 1400], stallRate: 0 }))
    });
    const song = j.song(j.play(j.host).videoId);
    j.world.scrub(j.host, song.duration - 3);
    await j.world.run(300);
    j.host.tab.input.reachEnd(); // YTM ran into the end by itself
    await j.world.run(400);
    j.world.click(j.host, 'play'); // the button says Play: the player sits at the end
    await j.world.run(12000);
    assert.equal(j.play(j.host).videoId, song.videoId);
    assert.ok(j.play(j.host).playing, `the Jam was paused at ${j.pos(j.host)?.toFixed(2)} instead of restarted`);
    assert.ok(j.pos(j.host) > 5 && j.pos(j.host) < 20, `restarted from the top: at ${j.pos(j.host)}`);
    assert.ok(await j.followsWithin(6000));
    assert.deepEqual(j.errors(), []);
  }), { numRuns: Math.max(RUNS, 30) });
});

// ---------- M5: lyrics ----------

// A rate-limited answer is pushed ready but never cached, and a shift change
// re-read only the cache: the first +0.25 s click sent "loading" and the
// lyrics never came back.
test('B50 shifting uncached lyrics keeps them on screen', async () => {
  const rate429 = url => (!url.startsWith('https://lrclib.net/') ? null : { ok: false, status: 429, json: async () => null });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 2, max: 4 }), fc.constantFrom(0.25, -0.25), async (seed, n, delta) => {
    const j = await jam({ seed, peers: n, fetchImpl: rate429 });
    const id = j.world.songs.songs[6].videoId;
    j.world.pick(j.guests[0], id);
    const ready = await j.world.until(() => j.peers.every(q => q.panel.lyrics?.videoId === id && q.panel.lyrics.status === 'ready'), 45000);
    assert.ok(ready, 'lyrics reached ready');
    j.world.lyricsShift(j.guests[0], delta);
    // Wait for the shift to be seen (not just for the panels to stay ready:
    // they were ready before the click).
    const kept = await j.world.until(() => j.peers.every(q => q.panel.lyrics?.videoId === id && q.panel.lyrics.status === 'ready' && q.panel.lyrics.shift === delta), 8000);
    assert.ok(kept, `a shift left the uncached lyrics at ${JSON.stringify(j.peers.map(q => [q.panel.lyrics?.status, q.panel.lyrics?.shift]))}`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// A tab reloading mid-fetch used to leave the worker waiting on the dead
// port's YTM lyrics for the full 15 s timeout before falling through to
// LRCLIB, so the reloaded tab stared at "Finding lyrics..." for ages.
test('B51 a tab that reloads during a lyrics fetch has lyrics again within seconds', async () => {
  const lrclibOk = url => (!url.startsWith('https://lrclib.net/') ? null : { ok: true, status: 200, json: async () => [{ id: 1, trackName: 'x', artistName: 'y', duration: 9999, plainLyrics: 'hello', instrumental: false }] });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 2, fetchImpl: lrclibOk });
    const id = j.world.songs.songs[6].videoId;
    j.world.pick(j.guests[0], id);
    const asked = await j.world.until(() => j.guests[0].panel.lyrics?.videoId === id && j.guests[0].panel.lyrics.status === 'loading', 5000);
    assert.ok(asked, 'the fetch started');
    await j.world.run(50); // the tab's YTM answer is pending when it reloads
    j.world.reloadTab(j.guests[0]);
    const t0 = j.world.sim.now;
    const ready = await j.world.until(() => j.guests[0].panel.lyrics?.videoId === id && j.guests[0].panel.lyrics.status === 'ready', 10000);
    assert.ok(ready, `no lyrics ${j.world.sim.now - t0} ms after the reload: ${JSON.stringify(j.guests[0].panel.lyrics)}`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: Math.max(RUNS, 30) });
});

// ---------- M7: the background's update check ----------

// The alarm and the popup each ran their own refreshUpdate(): concurrent
// checks doubled the GitHub API calls (60/hour budget) and raced each other
// into chrome.storage.local.
test('B52 a burst of concurrent update checks asks GitHub once', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 3 });
    const peer = j.guests[0];
    await j.world.run(500);
    const before = peer.fetches.length;
    // The alarm fires while the popup opens: two entry points, one worker.
    peer.worker.chrome.alarms.onAlarm.fns[0]({ name: 'update-check' });
    j.world.popup(peer, { type: 'check-update' });
    await j.world.run(10000);
    const commits = peer.fetches.slice(before).filter(u => u.includes('/commits?'));
    assert.equal(commits.length, 1, `${commits.length} concurrent GitHub checks ran in one worker`);
    assert.ok(peer.local.get('update')?.checkedAt, 'no update answer stored');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// One burst, one answer: a failed check must not overwrite a fresh success,
// and every caller of the burst sees the same result.
test('B53 concurrent checks agree on one stored answer', async () => {
  // The first commits call succeeds; a second concurrent check would be
  // rate-limited. With coalescing there is no second check, so the stored
  // answer is the success and every caller saw it.
  let sequences = 0;
  const commit200 = { ok: true, status: 200, json: async () => [{ sha: 'abc123' }] };
  const contents200 = { ok: true, status: 200, json: async () => [{ type: 'file', name: 'background.js', sha: 'x', download_url: 'https://raw.githubusercontent.com/mavolty/yt-music-jam/jam/extension/background.js' }] };
  const rate429 = { ok: false, status: 429, json: async () => null };
  const firstWins = url => {
    if (!url.includes('api.github.com')) return null;
    if (url.includes('/commits?')) {
      sequences++;
      return sequences === 1 ? commit200 : rate429;
    }
    return sequences === 1 ? contents200 : rate429; // contents belongs to the same sequence
  };
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    sequences = 0;
    const j = await jam({ seed, peers: 2, fetchImpl: firstWins });
    const peer = j.guests[0];
    await j.world.run(500);
    const replies = [];
    const collect = () => j.world.popup(peer, { type: 'check-update' }).then(r => replies.push(r));
    peer.worker.chrome.alarms.onAlarm.fns[0]({ name: 'update-check' });
    collect();
    collect();
    await j.world.run(10000);
    assert.ok(replies.length >= 2, 'both callers were answered');
    const first = JSON.stringify(replies[0]);
    for (const r of replies.slice(1)) assert.equal(JSON.stringify(r), first, 'callers of one burst got different answers');
    assert.ok(replies.every(r => !r?.error), 'a caller was told the check failed');
    assert.equal(peer.local.get('update')?.error, undefined, `storage kept an error: ${JSON.stringify(peer.local.get('update'))}`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Found in review of the session machine: once the relay ended the Jam the
// worker sent the panel no Jam at all, so the card vanished instead of
// saying "Jam ended · Playback is yours again" until the person pressed
// Done, as it did before.
test('B54 a Jam the host ended stays on every guest panel as ended', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 2, max: 4 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    await j.world.leave(j.host);
    await j.world.run(2000);
    for (const q of j.guests) {
      assert.equal(q.panel.jam?.status, 'ended', `${q.label}'s panel shows the ended Jam`);
      assert.equal(q.panel.jam?.code, j.code, `${q.label}'s panel still names the Jam`);
    }
    j.world.popup(j.guests[0], { type: 'dismiss' });
    await j.world.run(500);
    assert.equal(j.guests[0].panel.jam, null, 'Done clears it');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// The same review: while the connection heals, the popup and the panel say
// "Reconnecting…" from the drop until the Jam is live again; a retry under
// way is no new "connecting" Jam.
test('B55 a dropped connection reads as reconnecting until it is live again', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 50, max: 3000 }), async (seed, notice) => {
    const j = await jam({ seed, peers: 2 });
    const g = j.guests[0];
    // The relay is out of reach for a while, so retries dial and fail.
    j.world.relay.unreachable = true;
    j.world.sim.after(notice + 3000, () => { j.world.relay.unreachable = false; }, 'test');
    j.world.dropNetwork(g, 'clean', notice);
    const seen = [];
    for (let t = 0; t < 600; t++) {
      await j.world.run(20);
      const { status } = await j.world.status(g);
      if (seen.at(-1) !== status) seen.push(status);
      if (status === 'live' && seen.includes('reconnecting')) break;
    }
    assert.deepEqual(seen.filter(s => s !== 'live'), ['reconnecting'], `statuses ${seen.join(' -> ')}`);
    assert.equal(seen.at(-1), 'live', 'it heals');
  }), { numRuns: RUNS });
});

// Found with B55: a socket that had been live kept no retry count, so the
// next reconnect delay was RECONNECT_MS[NaN], no delay at all, and with the
// relay unreachable the worker dialled it in a hot loop.
test('B56 while the relay cannot be reached, reconnects back off, then heal', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 8000, max: 20000 }), async (seed, outage) => {
    const j = await jam({ seed, peers: 2 });
    const g = j.guests[0];
    const relay = j.world.relay;
    relay.unreachable = true;
    const before = relay.attempts;
    j.world.dropNetwork(g, 'clean', 50);
    await j.world.run(outage);
    // Backoff 0.25, 0.5, 1, 2, then every 4 s: about outage / 4 s + 4 tries.
    const tries = relay.attempts - before;
    assert.ok(tries <= Math.ceil(outage / 4000) + 5, `${tries} tries in ${outage} ms`);
    relay.unreachable = false;
    await j.world.run(6000);
    assert.equal((await j.world.status(g)).status, 'live', 'it reconnects once the relay is back');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});
