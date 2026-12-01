// Review fixes for relay/worker.js, extension/background.js and
// extension/page.js: each bug as a property in the simulator (B75-B89).
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';
import { createWorld } from '../sim/world.mjs';

const RUNS = Number(process.env.RUNS || 20);
const GRACE = 30 * 1000;

const roomOf = (world, peer) => {
  const roomId = world.stored(peer)?.session?.roomId;
  return roomId ? world.relay.rooms.get(roomId) : null;
};

async function hostLeaves(world, j) {
  world.dropNetwork(j.host, 'clean', 150);
  await world.run(100);
  j.host.worker.timers.dispose();
  j.host.worker = null;
  await world.run(500);
}

// ---------- Relay: R1-R6 ----------

// R1: a knock after data.expires ran persist() and syncAlarm() instead of
// end(), leaving connected peers alive with no alarm and frames still flowing;
// webSocketMessage must also ignore every frame except ping once ended.
test('B75 a knock past the TTL ends the room for connected peers and stops forwarding', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 3, max: 5 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    const late = j.peers.at(-1);
    const active = j.peers.slice(0, -1);
    await j.world.leave(late);
    await j.world.run(500);
    const roomId = j.world.stored(j.host).session.roomId;
    const room = j.world.relay.rooms.get(roomId);
    const meta = room.storage.get('meta');
    // The TTL passed just before the alarm fired, and a late peer knocks.
    room.storage.set('meta', { ...meta, expires: j.world.sim.now - 10 });
    j.world.relay.setAlarm(roomId, j.world.sim.now + 60000);
    j.world.relay.redeploy(roomId);
    await j.world.join(late, j.code);
    await j.world.run(2000);
    const lateStatus = await j.world.status(late);
    assert.equal(lateStatus.status, 'ended', 'the late knock is refused');
    assert.equal(lateStatus.endedReason, 'expired', 'refused as expired');
    for (const q of active) {
      assert.equal((await j.world.status(q)).status, 'ended', `${q.label} was never told the room expired`);
    }
    assert.equal(room.alarmAt, null, 'no alarm remains');
    assert.equal(room.sockets.size, 0, 'all sockets closed');
    // Once ended, webSocketMessage ignores non-ping frames and still answers pings.
    const sentA = [], sentB = [];
    const sockA = { send: d => sentA.push(d), close() {}, deserializeAttachment: () => ({ peer: 'a', role: 'host' }) };
    const sockB = { send: d => sentB.push(d), close() {}, deserializeAttachment: () => ({ peer: 'b', role: 'guest' }) };
    const connA = { server: sockA }, connB = { server: sockB };
    room.sockets.add(connA);
    room.sockets.add(connB);
    await room.room.webSocketMessage(sockA, '{"e":"stale"}');
    assert.deepEqual(sentB, [], 'ended room forwarded a non-ping frame');
    await room.room.webSocketMessage(sockA, '{"t":"ping","c":7}');
    assert.equal(sentA.length, 1, 'ended room still answers ping');
    assert.ok(sentA[0].startsWith('{"t":"pong","c":7,'));
    room.sockets.delete(connA);
    room.sockets.delete(connB);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// R2: HOST_CONNECT moved this.room (carrying stale hostGoneAt) before the
// MAX_PEERS refusal, leaving a full hostless room `active` in memory so alarm()
// re-armed the 12 h TTL instead of ending it after the 30 s grace.
test('B76 a host refused by a full hostAway room leaves the grace intact and reconnect clears hostGoneAt', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    // 1 host + 7 guests fill MAX_PEERS; host leaves -> 8th guest joins while
    // hostAway so 8 guests fill the room before the host tries to return.
    const w = await createWorld({ seed, peers: 9 });
    const [host, ...guests] = w.peers;
    const { code } = await w.start(host);
    for (const g of guests.slice(0, 7)) await w.join(g, code);
    await w.run(1500);
    await hostLeaves(w, { host });
    await w.join(guests[7], code);
    await w.run(1000);
    const room = roomOf(w, guests[0]);
    assert.ok(room.storage.get('hostGoneAt'), 'room entered hostAway');
    assert.equal(room.sockets.size, 8, '8 guests fill MAX_PEERS while hostAway');
    await w.restartWorker(host, 200);
    await w.run(1500);
    const hostStatus = await w.status(host);
    assert.equal(hostStatus.status, 'ended', 'host refused from full room');
    assert.equal(hostStatus.endedReason, 'full');
    await w.run(GRACE + 2000);
    for (const g of guests) {
      assert.equal((await w.status(g)).status, 'ended', `${g.label} stayed open past grace after refused host`);
    }
    assert.ok(room.storage.get('meta').ended, 'room ended on grace, not 12 h TTL');
    assert.deepEqual(w.sim.errors, []);

    // When a host CAN reconnect from hostAway, active does not keep stale hostGoneAt.
    const j2 = await jam({ seed: seed + 1, peers: 3, play: false });
    await hostLeaves(j2.world, j2);
    const room2 = roomOf(j2.world, j2.guests[0]);
    await j2.world.restartWorker(j2.host, 200);
    await j2.world.run(1500);
    assert.equal((await j2.world.status(j2.host)).status, 'live');
    assert.equal(room2.room.room.data.hostGoneAt, undefined, 'active room carried stale hostGoneAt');
    assert.deepEqual(j2.errors(), []);
  }), { numRuns: Math.min(RUNS, 10) });
});

// R3: {"t":"end"} arriving while the room is hostAway was refused by the
// machine, yet end() still ran and left hostAway persisted with the grace alarm.
test('B77 host end arriving in hostAway cleanly ends the room with no refusal', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 2, max: 4 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    const roomId = j.world.stored(j.host).session.roomId;
    const room = j.world.relay.rooms.get(roomId);
    // Room wakes from storage in hostAway while the host socket still delivers end.
    room.storage.set('hostGoneAt', j.world.sim.now - 1000);
    j.world.relay.redeploy(roomId);
    await j.world.leave(j.host);
    await j.world.run(2000);
    const refused = j.world.machineLog.filter(e => e.kind === 'refused');
    assert.deepEqual(refused, [], `machine refused HOST_END: ${JSON.stringify(refused)}`);
    assert.ok(room.storage.get('meta').ended, 'tombstone persisted');
    assert.equal(room.storage.has('hostGoneAt'), false, 'hostGoneAt removed');
    assert.equal(room.alarmAt, null, 'alarm deleted');
    for (const g of j.guests) assert.equal((await j.world.status(g)).status, 'ended');
    await j.world.leave(j.guests[0]);
    await j.world.run(300);
    await j.world.join(j.guests[0], j.code);
    await j.world.run(1000);
    assert.equal((await j.world.status(j.guests[0])).status, 'ended', 'cannot rejoin ended room');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// R4: constructor must not touch alarms for nonexistent rooms, and must only
// write the alarm when getAlarm() differs from the derived deadline.
test('B78 constructor skips alarm writes for nonexistent rooms and matching wakes', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 3, play: false });
    const roomId = j.world.stored(j.host).session.roomId;
    const room = j.world.relay.rooms.get(roomId);
    // Nonexistent room: zero alarm writes.
    await j.world.join(j.guests[1], 'ZZZZ99');
    await j.world.run(500);
    const orphan = [...j.world.relay.rooms.values()].find(e => e.storage.size === 0);
    assert.ok(orphan, 'orphan room created');
    assert.equal(orphan.alarmReads, 0, 'nonexistent room read alarm storage');
    assert.equal(orphan.alarmWrites, 0, 'nonexistent room wrote an alarm');

    // Active room wake with matching alarm: zero writes.
    const beforeActive = room.alarmWrites;
    j.world.relay.redeploy(roomId);
    await j.world.run(6000); // guest ping wakes the room
    assert.equal(room.alarmWrites, beforeActive, 'active wake rewrote an unchanged alarm');

    // hostAway wake with matching alarm: zero writes.
    await hostLeaves(j.world, j);
    const beforeAway = room.alarmWrites;
    j.world.relay.redeploy(roomId);
    await j.world.run(6000);
    assert.equal(room.alarmWrites, beforeAway, 'hostAway wake rewrote an unchanged alarm');

    // Ended room wake with no alarm: zero writes.
    await j.world.run(GRACE);
    const beforeEnded = room.alarmWrites;
    j.world.relay.redeploy(roomId);
    await j.world.join(j.guests[1], j.code);
    await j.world.run(500);
    assert.equal(room.alarmWrites, beforeEnded, 'ended wake wrote an alarm');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// R5: a replaced socket lingering in CLOSING in getWebSockets() must be ignored
// in presence(), forwarding, stillHere, and the MAX_PEERS others count.
test('B79 replaced sockets in CLOSING are ignored by presence, forwarding, stillHere and MAX_PEERS', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    // 1. presence, forwarding, and stillHere on host replacement
    const w = await createWorld({ seed, peers: 3, latency: () => 80 });
    const [host, g1, g2] = w.peers;
    const { code } = await w.start(host);
    await w.join(g1, code);
    await w.join(g2, code);
    await w.run(1000);
    const room = roomOf(w, host);
    // Silent drop on host: server still holds host's old socket when host
    // reconnects after 15 s heartbeat timeout, putting oldWs into CLOSING for 80 ms.
    w.dropNetwork(host, 'silent');
    await w.until(() => [...room.sockets].some(c => c.serverClosed), 22000);
    // During the 80 ms CLOSING window, g1 sends a chat message: forwarding must not throw
    // and presence must not duplicate the host.
    w.chat(g1, 'during-closing');
    await w.run(20);
    assert.deepEqual(w.sim.errors, [], 'forwarding threw on replaced socket');
    assert.equal(g1.panel.jam.partners.length, 2, `duplicate peer in presence: ${JSON.stringify(g1.panel.jam.partners)}`);
    // Now kill host's NEW socket while oldWs is STILL in CLOSING: stillHere must ignore oldWs
    // so the room enters hostAway immediately.
    w.dropNetwork(host, 'clean', 5);
    await w.run(10);
    host.worker.timers.dispose();
    host.worker = null;
    await w.run(1000);
    assert.ok(room.storage.get('hostGoneAt'), 'stillHere counted replaced socket and missed HOST_LEFT');
    await w.run(GRACE + 1000);
    assert.ok(room.storage.get('meta').ended, 'room ended on grace');
    assert.deepEqual(w.sim.errors, []);

    // 2. MAX_PEERS others count ignores replaced sockets in CLOSING
    // 8 peers total (1 host + 7 guests). One guest reconnects silently (7 others + 1 replaced = 8 sockets
    // in getWebSockets); an 8th peer knocking during the 80 ms CLOSING window only sees 7 live others.
    const w2 = await createWorld({ seed: seed + 1, peers: 9, latency: () => 80 });
    const h2 = w2.peers[0];
    const { code: code2 } = await w2.start(h2);
    for (const g of w2.peers.slice(1, 7)) await w2.join(g, code2);
    await w2.run(1000);
    const room2 = roomOf(w2, h2);
    // 7 live peers (host + 6 guests). Silent drop guest 1; when it reconnects,
    // room2 has 7 live + 1 replaced CLOSING = 8 sockets. Guest 7 (the 8th peer) knocks!
    const replacer = w2.peers[1];
    const eighth = w2.peers[7];
    w2.dropNetwork(replacer, 'silent');
    await w2.until(() => [...room2.sockets].some(c => c.serverClosed), 22000);
    // Immediately knock with the 8th peer while replacer's old socket is still CLOSING.
    w2.popup(eighth, { type: 'join', code: code2, name: 'Eighth' });
    await w2.run(1500);
    assert.equal((await w2.status(eighth)).status, 'live', 'replaced socket counted toward MAX_PEERS');
    assert.deepEqual(w2.sim.errors, []);
  }), { numRuns: Math.min(RUNS, 8) });
});

// R6: end() wraps each peer's send/close in try/catch so one broken socket
// cannot prevent other peers from ending, and persist() writes delete('hostGoneAt')
// + put('meta', ...) instead of deleteAll().
test('B80 end() finishes closing all peers when one socket throws and avoids deleteAll()', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 3, play: false });
    const room = roomOf(j.world, j.host);
    // Break the first guest's server socket so send() throws inside end().
    const hostPeer = j.world.stored(j.host).session.peer;
    const guestConns = [...room.sockets].filter(c => c.server.deserializeAttachment()?.peer !== hostPeer);
    assert.equal(guestConns.length, 2);
    guestConns[0].server.send = () => { throw new Error('broken socket'); };
    await j.world.leave(j.host);
    await j.world.run(2000);
    // At least the healthy guest (in fact both guests, since close() still ran) ended cleanly.
    const statuses = await Promise.all(j.guests.map(g => j.world.status(g)));
    assert.ok(statuses.every(s => s.status === 'ended'), `guest missed end(): ${JSON.stringify(statuses)}`);
    assert.equal(room.deleteAlls, 0, 'ended tombstone used deleteAll()');
    assert.ok(room.storage.get('meta').ended);
    assert.equal(room.storage.has('hostGoneAt'), false);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// ---------- Worker: W1-W9 ----------

// W1: while conn is `joining`, snapshot() returned status 'connecting' with
// code: null (crashing popup.js:32 on [...s.code]); restore()'s begin must
// also carry code, role and name.
test('B81 snapshot() carries code, role and name while joining (popup probe and double-click)', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('start', 'join'), async (seed, kind) => {
    const w = await createWorld({ seed, peers: 2 });
    const [host, guest] = w.peers;
    let code = 'ABCDEF';
    if (kind === 'join') {
      code = (await w.start(host)).code;
    }
    const target = kind === 'start' ? host : guest;
    const msg = kind === 'start' ? { type: 'start', name: 'Amina' } : { type: 'join', code, name: 'Budi' };
    const seen = [];
    // Fire begin (double-click + mid-begin status probes while storage.local is awaiting).
    const p1 = w.popup(target, msg).then(r => seen.push(r));
    w.sim.after(1, () => { w.popup(target, { type: 'status' }).then(r => seen.push(r)); }, 'test');
    w.sim.after(2, () => { w.popup(target, msg).then(r => seen.push(r)); }, 'test');
    await w.run(1500);
    await p1;
    assert.ok(seen.length >= 2, 'observed mid-begin snapshots');
    for (const s of seen) {
      assert.ok(s, 'snapshot returned');
      if (s.status !== 'idle') {
        assert.equal(typeof s.code, 'string', `non-idle status ${s.status} had code=${s.code}`);
        assert.equal(s.code.length, 6, `code length for ${s.status}`);
        assert.equal(s.role, kind === 'start' ? 'host' : 'guest');
        assert.equal(s.name, msg.name);
      }
    }
    assert.deepEqual(w.sim.errors, []);
  }), { numRuns: RUNS });
});

// W2: syncLyrics() refetched a ready-but-uncached (429) song on every Play,
// Pause, Seek or hello, dropping the panel to loading and hammering LRCLIB.
test('B82 Play, Pause, Seek and hello keep ready uncached lyrics without refetching LRCLIB', async () => {
  const rate429 = url => (!url.startsWith('https://lrclib.net/') ? null : { ok: false, status: 429, json: async () => null });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 2, fetchImpl: rate429 });
    const g = j.guests[0];
    const id = j.world.songs.songs[6].videoId;
    j.world.pick(j.host, id);
    const ready = await j.world.until(() => g.panel.lyrics?.videoId === id && g.panel.lyrics.status === 'ready', 45000);
    assert.ok(ready, 'lyrics reached ready');
    const before = g.fetches.filter(u => u.includes('lrclib')).length;
    let sawLoading = false;
    const orig = g.panel;
    let currentLyrics = orig.lyrics;
    Object.defineProperty(orig, 'lyrics', {
      configurable: true,
      get: () => currentLyrics,
      set: v => { currentLyrics = v; if (v?.videoId === id && v.status === 'loading') sawLoading = true; }
    });
    // Pause, Play, Seek, and tab hello (reconnect).
    j.world.click(j.host, 'play');
    await j.world.run(800);
    j.world.click(j.host, 'play');
    await j.world.run(800);
    j.world.scrub(j.host, 20);
    await j.world.run(800);
    g.bridge.postMessage({ type: 'hello' });
    await j.world.run(1500);
    const after = g.fetches.filter(u => u.includes('lrclib')).length;
    assert.equal(sawLoading, false, 'panel dropped back to loading for a ready song');
    assert.equal(after, before, `LRCLIB refetched ${after - before} times for an already-ready song`);
    assert.equal(g.panel.lyrics?.status, 'ready');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// W3: lyrics lookup must not run while port === null (e.g. on restore() before
// a tab connects, or if the port disappears before the title wait ends); the
// tab's hello starts the full lookup with YTM's duration.
test('B83 lyrics lookup waits for a connected tab so duration is not lost or cached degraded', async () => {
  const lrclibByDuration = url => {
    if (!url.startsWith('https://lrclib.net/')) return null;
    if (url.includes('/api/get?') && url.includes('duration=')) {
      const m = url.match(/duration=(\d+)/);
      const dur = m ? Number(m[1]) : 180;
      return {
        ok: true, status: 200,
        json: async () => ({ id: 10, trackName: 'x', artistName: 'y', duration: dur, syncedLyrics: '[00:01.00]synced line\n[00:05.00]second line', plainLyrics: 'synced line', instrumental: false })
      };
    }
    return {
      ok: true, status: 200,
      json: async () => [{ id: 11, trackName: 'x', artistName: 'y', duration: 999, plainLyrics: 'degraded plain only', instrumental: false }]
    };
  };
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 2, fetchImpl: lrclibByDuration });
    const g = j.guests[0];
    const id = j.world.songs.songs[6].videoId;
    // Part A: worker restarts while no tab is connected.
    j.world.pick(j.host, id);
    assert.ok(await j.world.until(() => g.panel.lyrics?.videoId === id && g.panel.lyrics.status === 'ready', 15000), 'initial fetch settled');
    j.world.closeTab(g);
    await j.world.run(100);
    const beforeRestore = g.fetches.filter(u => u.includes('lrclib')).length;
    const beforeLog = j.world.machineLog.length;
    await j.world.restartWorker(g, 150);
    await j.world.run(3000);
    assert.equal(g.fetches.filter(u => u.includes('lrclib')).length, beforeRestore, 'restore() queried LRCLIB with no tab');
    const findsWhileNoTab = j.world.machineLog.slice(beforeLog).filter(e => e.owner === `bg-${g.label}` && e.name === 'lyrics' && e.event === 'find');
    assert.deepEqual(findsWhileNoTab, [], 'syncLyrics() started a find while no tab was connected');
    // Reconnect tab: hello triggers the full lookup with duration -> synced lyrics.
    j.world.openTab(g, { videoId: id });
    const ready = await j.world.until(() => g.panel.lyrics?.videoId === id && g.panel.lyrics.status === 'ready', 15000);
    assert.ok(ready, 'tab hello started the lyrics lookup');
    assert.equal(g.panel.lyrics.kind, 'synced', `got degraded lyrics (${g.panel.lyrics.kind}) instead of synced`);

    // Part B: tab disconnects during the 3 s title wait for an untitled song.
    const id2 = j.world.songs.songs[7].videoId;
    j.world.panelIntent(j.host, { kind: 'song', auto: false, song: { videoId: id2 } });
    await j.world.run(300); // g is now in `finding` (title wait)
    const beforeDrop = g.fetches.filter(u => u.includes('lrclib')).length;
    j.world.closeTab(g);
    await j.world.run(4500); // past LYRICS_TITLE_WAIT (3000 ms)
    assert.equal(g.fetches.filter(u => u.includes('lrclib')).length, beforeDrop, 'title wait queried LRCLIB after port disconnected');
    j.world.openTab(g, { videoId: id2 });
    const ready2 = await j.world.until(() => g.panel.lyrics?.videoId === id2 && g.panel.lyrics.status === 'ready', 15000);
    assert.ok(ready2, 'reopened tab fetched lyrics after title wait cleared');
    assert.equal(g.panel.lyrics.kind, 'synced', `got ${g.panel.lyrics.kind} after title wait clear`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// W4: onConnect replacing an existing port did not flush ytmWaiters, stalling
// the lyrics fetch for the full 15 s YTM_LYRICS_TIMEOUT.
test('B84 opening a second tab mid-fetch flushes ytmWaiters instead of stalling 15 s', async () => {
  const lrclibOk = url => (!url.startsWith('https://lrclib.net/') ? null : { ok: true, status: 200, json: async () => [{ id: 1, trackName: 'x', artistName: 'y', duration: 9999, plainLyrics: 'hello', instrumental: false }] });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 2, fetchImpl: lrclibOk });
    const g = j.guests[0];
    const id = j.world.songs.songs[6].videoId;
    j.world.pick(g, id);
    const asked = await j.world.until(() => g.panel.lyrics?.videoId === id && g.panel.lyrics.status === 'loading', 5000);
    assert.ok(asked, 'fetch started');
    await j.world.run(50); // tab 1 was asked lyrics-ytm and is still connected
    // Open a second tab WITHOUT disconnecting tab 1 first: onConnect replaces port.
    j.world.openTab(g, { videoId: id });
    const t0 = j.world.sim.now;
    const ready = await j.world.until(() => g.panel.lyrics?.videoId === id && g.panel.lyrics.status === 'ready', 6000);
    assert.ok(ready, `lyrics stalled ${j.world.sim.now - t0} ms after port replacement`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// W5: send() read ws after await seal(). A leave/close in between threw on
// null ws; a new begin in between sent the old Jam's sealed frame on the new socket.
test('B85 send() checks socket and generation after await seal()', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const rejections = [];
    const onRej = err => rejections.push(err);
    process.on('unhandledRejection', onRej);
    try {
      const j = await jam({ seed, peers: 2, play: false });
      const g = j.guests[0];
      const subtle = g.worker.context.crypto.subtle;
      const origEncrypt = subtle.encrypt.bind(subtle);
      let delayMs = 80;
      subtle.encrypt = (...args) => new Promise((resolve, reject) => {
        const d = delayMs;
        origEncrypt(...args).then(out => {
          if (d > 0) j.world.sim.after(d, () => resolve(out), 'crypto');
          else resolve(out);
        }, reject);
      });

      // Part A: leave while seal() is in flight -> must not throw on null ws.
      j.world.chat(g, 'sent-just-before-leave');
      j.world.sim.after(10, () => { j.world.popup(g, { type: 'leave' }); }, 'test');
      await j.world.run(300);
      assert.deepEqual(rejections, [], `send() threw after leave: ${rejections[0]?.message}`);

      // Part B: new Jam opens while an old Jam's seal() is still in flight ->
      // old sealed frame must never be sent on the new socket.
      delayMs = 0;
      await j.world.join(g, j.code);
      await j.world.run(500);
      let delayedOnce = true;
      let oldFrame = null;
      subtle.encrypt = (alg, key, data) => new Promise((resolve, reject) => {
        const hold = delayedOnce;
        delayedOnce = false;
        origEncrypt(alg, key, data).then(out => {
          if (hold) {
            const bytes = new Uint8Array(12 + out.byteLength);
            bytes.set(alg.iv);
            bytes.set(new Uint8Array(out), 12);
            let bin = '';
            for (const b of bytes) bin += String.fromCharCode(b);
            oldFrame = JSON.stringify({ e: btoa(bin) });
            j.world.sim.after(300, () => resolve(out), 'crypto');
          } else {
            resolve(out);
          }
        }, reject);
      });
      j.world.chat(g, 'old-jam-secret');
      // Start a brand-new Jam 10 ms later; its socket opens well before 300 ms.
      const newFrames = [];
      j.world.sim.after(10, () => { j.world.popup(g, { type: 'start', name: 'NewHost' }); }, 'test');
      await j.world.until(() => g.ws && g.ws.readyState === 1 && j.world.stored(g)?.session?.code !== j.code, 200);
      const newWs = g.ws;
      const origSend = newWs.send.bind(newWs);
      newWs.send = data => { newFrames.push(data); return origSend(data); };
      // Wait for the delayed 300 ms old-Jam seal() to settle; oldFrame must never go out on newWs.
      await j.world.run(500);
      assert.ok(oldFrame, 'captured old Jam frame');
      assert.equal(newFrames.includes(oldFrame), false, 'old Jam frame was sent on the new Jam socket');
      assert.deepEqual(rejections, []);
      assert.deepEqual(j.errors(), []);
    } finally {
      process.off('unhandledRejection', onRej);
    }
  }), { numRuns: RUNS });
});

// W6: lastChatAt was lost on a worker restart; a peer whose local clock is
// behind server time sent a second message stamped earlier than its first.
test('B86 restore() seeds lastChatAt so messages keep send order across a worker restart', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 500, max: 4000 }), async (seed, behind) => {
    const j = await jam({ seed, peers: 2, skews: [-behind, 0], play: false });
    // Host has synced its clock (offset ≈ +behind), so msg 1 is stamped at ~serverNow.
    j.world.chat(j.host, 'first-before-restart');
    await j.world.run(300);
    // Restart host worker: clock.offset resets to 0 until pongs return; send msg 2 at once.
    await j.world.restartWorker(j.host, 100);
    j.world.chat(j.host, 'second-after-restart');
    await j.world.run(2000);
    for (const p of j.peers) {
      const texts = p.panel.chat.map(m => m.text);
      assert.deepEqual(texts, ['first-before-restart', 'second-after-restart'], `${p.label} saw swapped order: ${JSON.stringify(texts)}`);
    }
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// W8: live --silent--> connecting kept stale peers, and connection status
// changes did not push jam to the panel so it never showed Reconnecting...
test('B87 silent reconnect clears stale peers and pushes status changes to the panel', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 2, play: false });
    const g = j.guests[0];
    assert.equal(g.panel.jam?.status, 'live');
    assert.equal(g.panel.jam?.partners.length, 1);

    // Silent drop with relay unreachable: after 15 s heartbeat dials again.
    j.world.relay.unreachable = true;
    j.world.dropNetwork(g, 'silent');
    await j.world.until(() => (g.ws?.readyState === 0), 20000);
    await j.world.run(1); // deliver the port message pushed on dial (before 1006 at >=20 ms)
    // Right on dial (before the socket fails with 1006): panel shows reconnecting & no stale partners.
    assert.equal(g.ws?.readyState, 0, 'still dialling');
    assert.equal(g.panel.jam?.status, 'reconnecting', `panel status on silent dial was ${g.panel.jam?.status}`);
    assert.deepEqual(g.panel.jam?.partners, [], `stale partners kept on silent dial: ${JSON.stringify(g.panel.jam?.partners)}`);

    // Heal, then clean drop: panel updates to reconnecting on close, and back to live on open.
    j.world.relay.unreachable = false;
    await j.world.until(() => g.panel.jam?.status === 'live', 10000);
    j.world.relay.unreachable = true;
    j.world.dropNetwork(g, 'clean', 50);
    await j.world.run(200);
    assert.equal(g.panel.jam?.status, 'reconnecting', 'panel did not show reconnecting on close');
    assert.deepEqual(g.panel.jam?.partners, []);
    j.world.relay.unreachable = false;
    await j.world.until(() => g.panel.jam?.status === 'live', 10000);
    assert.equal(g.panel.jam?.status, 'live');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// W9: refreshUpdate() cleans up inside try/finally without unhandled rejection
// or hanging popup reply on storage failure; reload-after-update awaits restoring.
test('B88 refreshUpdate() survives storage rejection and reload-after-update awaits restoring', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const rejections = [];
    const onRej = err => rejections.push(err);
    process.on('unhandledRejection', onRej);
    try {
      const j = await jam({ seed, peers: 2, play: false });
      const g = j.guests[0];
      // Part A: storage.local.get rejects during refreshUpdate().
      const local = g.worker.chrome.storage.local;
      const origGet = local.get;
      local.get = () => Promise.reject(new Error('storage failed'));
      let reply1 = undefined;
      j.world.popup(g, { type: 'check-update' }).then(r => { reply1 = r; });
      await j.world.run(500);
      assert.deepEqual(rejections, [], `unhandled rejection on storage failure: ${rejections[0]?.message}`);
      assert.ok(reply1 !== undefined && reply1 !== null, 'popup never received a reply when storage failed');
      // Restore storage: the machine must have settled to idle so a later check succeeds.
      local.get = origGet;
      let reply2 = null;
      j.world.popup(g, { type: 'check-update' }).then(r => { reply2 = r; });
      await j.world.run(3000);
      assert.ok(reply2?.checkedAt, 'update check wedged after storage failure');

      // Part B: reload-after-update arriving mid-restore waits for restoring before leaving.
      const h = j.host;
      h.worker.timers.dispose();
      h.worker = null;
      const down = 150;
      await j.world.restartWorker(h, down, {
        ms: down + 1,
        fn: () => { j.world.popup(h, { type: 'reload-after-update' }); }
      });
      await j.world.run(2000);
      assert.equal(h.reloads.length, 1, 'reload was called');
      assert.equal(j.world.stored(h), null, 'reload-after-update raced restoring and left stored Jam behind');
      assert.deepEqual(j.errors(), []);
    } finally {
      process.off('unhandledRejection', onRej);
    }
  }), { numRuns: RUNS });
});

// ---------- Page: P1 ----------

// P1: togglePlay() sent video().currentTime even while the video still held the
// previous song during a song load, jumping the new song to the old position.
test('B89 togglePlay() never sends the old song position while loading a new song', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.constantFrom('pause', 'play'), fc.double({ min: 0.4, max: 0.65, noNaN: true }), async (seed, mode, frac) => {
    const j = await jam({
      seed, peers: 2,
      tabs: [{ stallRate: 0, navDelay: [40, 40] }, { stallRate: 0, navDelay: [40, 40] }]
    });
    const [host, guest] = j.peers;
    const song1 = j.play(host).videoId;
    const song2 = j.world.songs.songs[3].videoId;
    const oldPos = Math.floor(j.song(song1).duration * frac);
    // Both peers play song 1 past oldPos, then guest gets a slow load for song 2.
    j.world.scrub(host, oldPos);
    assert.ok(await j.world.until(() => j.world.player(guest).videoId === song1 && j.world.player(guest).time >= oldPos - 1 && !j.world.player(guest).paused, 6000), 'guest playing song 1');
    guest.tab.setOpt('navDelay', [3000, 3000]);
    // Host switches to song 2 (starting at 0); for 'play' mode, host pauses song 2 at ~0.
    j.world.pick(host, song2);
    if (mode === 'play') {
      await j.world.run(300);
      j.world.panelIntent(host, { kind: 'pause', pos: 0 });
    }
    // Wait until guest has target=song2 while its video is STILL on song 1 at ~oldPos.
    const midLoad = await j.world.until(() => guest.panel.target?.videoId === song2 && guest.panel.target.playing === (mode === 'pause'), 2000);
    assert.ok(midLoad, 'guest received song 2 target');
    assert.equal(j.world.player(guest).videoId, song1, 'guest video is still on song 1');
    assert.ok(j.world.player(guest).time > oldPos - 3, 'guest video still holds old song position');

    // Guest clicks play/pause while loading song 2.
    j.world.click(guest, 'play');
    await j.world.run(1000);
    const play = j.play(host);
    assert.equal(play.videoId, song2);
    assert.equal(play.playing, mode === 'play', `expected playing=${mode === 'play'}`);
    assert.ok(play.pos < Math.min(10, oldPos - 5), `old song's position (${play.pos.toFixed(1)} s) leaked onto new song`);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});
