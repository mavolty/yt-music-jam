// The relay's room lifecycle: how a Jam's Durable Object room is born,
// survives the host's absence, ends, and loads again after a deploy. The
// facts live in `test/sim/relay.mjs`'s model of the platform: one alarm per
// room (setAlarm replaces, deleteAlarm cancels), storage that survives a
// rebuilt Room, and blockConcurrencyWhile holding events back while it does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { jam } from '../sim/jam.mjs';

const RUNS = Number(process.env.RUNS || 20);
const GRACE = 30 * 1000;

const roomOf = (world, peer) => {
  const roomId = world.stored(peer)?.session?.roomId;
  return roomId ? world.relay.rooms.get(roomId) : null;
};

// The host's connection dies and its worker stays down, the way a laptop
// closing its lid does; the relay marks the host away.
async function hostLeaves(world, j) {
  world.dropNetwork(j.host, 'clean', 150);
  await world.run(100);
  j.host.worker.timers.dispose();
  j.host.worker = null;
  await world.run(500);
}

// Found in review: a guest joining while the host was away re-armed the
// room's single alarm with the 12 h TTL, so a Jam whose host left stayed
// open for 12 hours instead of ending 30 s after the host left.
test('B40 a guest joining while the host is away still ends the Jam within 31 s', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 3, max: 5 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    const guest = j.guests[0];
    await hostLeaves(j.world, j);
    const room = roomOf(j.world, guest);
    assert.ok(room.storage.get('hostGoneAt'), 'the relay marked the host away');
    // A guest rejoins during the grace window.
    await j.world.leave(guest);
    await j.world.run(300);
    await j.world.join(guest, j.code);
    await j.world.run(1000);
    assert.equal((await j.world.status(guest)).status, 'live', 'the rejoining guest is in the Jam');
    await j.world.run(31000);
    for (const q of j.peers.slice(1)) assert.equal((await j.world.status(q)).status, 'ended', `${q.label} after the host was gone`);
    assert.ok(room.storage.get('meta').ended, 'the room stored its tombstone');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Found in review: end() never deleted the room's alarm, and a host socket
// closing after the end re-armed one - so an ended room woke again, twice.
test('B41 an ended room holds no alarm, no sockets, and stays ended', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 3, max: 5 }), fc.constantFrom('host-ends', 'host-gone'), async (seed, n, how) => {
    const j = await jam({ seed, peers: n });
    const guest = j.guests[0];
    const room = roomOf(j.world, guest);
    if (how === 'host-ends') await j.world.leave(j.host);
    else { await hostLeaves(j.world, j); await j.world.run(GRACE + 3000); }
    await j.world.run(2000);
    assert.equal(room.alarmAt, null, 'no alarm left armed');
    assert.equal(room.sockets.size, 0, 'no socket left open');
    assert.deepEqual([...room.storage.keys()].sort(), ['meta'], 'only the tombstone remains');
    assert.ok(room.storage.get('meta').ended, 'the tombstone says ended');
    // Nobody can wake it again: a rejoining guest is refused, and a whole
    // grace window later the room is still asleep.
    await j.world.leave(guest);
    await j.world.run(300);
    await j.world.join(guest, j.code);
    await j.world.run(GRACE + 5000);
    assert.equal((await j.world.status(guest)).status, 'ended', 'a rejoining guest is refused');
    assert.equal(room.alarmAt, null, 'still no alarm');
    assert.deepEqual([...room.storage.keys()].sort(), ['meta']);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Durable Objects keep storage across deploys: a room that was live before
// the relay updated must load, work, and still end on the grace - even when
// the old code had already re-armed the 12 h TTL over it.
test('B42 a room the previous release left behind still loads and ends on time', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), fc.integer({ min: 3, max: 5 }), async (seed, n) => {
    const j = await jam({ seed, peers: n });
    const guest = j.guests[0];
    await hostLeaves(j.world, j);
    const room = roomOf(j.world, guest);
    const roomId = j.world.stored(guest).session.roomId;
    const meta = room.storage.get('meta');
    const hostGoneAt = room.storage.get('hostGoneAt');
    assert.ok(hostGoneAt, 'the old keys are in storage');
    // The previous release left the TTL re-armed over the grace once a
    // guest knocked. Then the relay updated (or the DO was evicted) and the
    // Room object rebuilds from storage alone.
    j.world.relay.setAlarm(roomId, meta.expires);
    assert.ok(j.world.relay.redeploy(roomId), 'the relay rebuilt the room');
    // Wake the rebuilt room via a guest heartbeat (not a fetch) so only the
    // constructor can repair the clobbered alarm.
    await j.world.run(6000);
    assert.equal(room.alarmAt, Math.min(meta.expires, hostGoneAt + GRACE), 'the constructor repaired the clobbered alarm');
    await j.world.leave(guest);
    await j.world.run(300);
    await j.world.join(guest, j.code);
    await j.world.run(1000);
    assert.equal((await j.world.status(guest)).status, 'live', 'the guest is in the rebuilt room');
    await j.world.run(26000);
    for (const q of j.peers.slice(1)) assert.equal((await j.world.status(q)).status, 'ended', `${q.label} after the host was gone`);
    assert.ok(room.storage.get('meta').ended, 'the rebuilt room ends on the grace, not the TTL');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// The room has one alarm, derived from its state: the TTL while the host is
// here, the first of the TTL and the host grace while it is away, nothing
// once it has ended. No event may leave the alarm anywhere else.
test('B43 the alarm is always exactly the deadline the room state implies', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 3 });
    const guest = j.guests[0];
    const room = roomOf(j.world, guest);
    const meta = room.storage.get('meta');
    assert.equal(room.alarmAt, meta.expires, 'active: the TTL arms the alarm');
    await hostLeaves(j.world, j);
    const grace = Math.min(meta.expires, room.storage.get('hostGoneAt') + GRACE);
    assert.equal(room.alarmAt, grace, 'host away: the first of the TTL and the grace');
    // A guest rejoins during the grace: the deadline must not move.
    await j.world.leave(guest);
    await j.world.run(300);
    await j.world.join(guest, j.code);
    await j.world.run(500);
    assert.equal(room.alarmAt, grace, 'a guest joining must not buy the room 12 hours');
    // The host comes back inside the grace, then ends the Jam.
    await j.world.restartWorker(j.host, 200);
    await j.world.run(1000);
    assert.equal(room.alarmAt, meta.expires, 'host back: the TTL again');
    await j.world.leave(j.host);
    await j.world.run(1500);
    assert.equal(room.alarmAt, null, 'ended: nothing armed');
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});

// Storage mirrors the room's state, no more: meta while it lives, joined by
// hostGoneAt only while the host is away, a bare tombstone once it ended -
// and nothing at all for a Jam nobody started.
test('B44 the room stores exactly what its state needs, no more', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 1e9 }), async seed => {
    const j = await jam({ seed, peers: 3 });
    const room = roomOf(j.world, j.guests[0]);
    await j.world.join(j.guests[1], 'ZZZZ99');
    await j.world.run(500);
    const orphan = [...j.world.relay.rooms.values()].find(e => e.storage.size === 0);
    assert.ok(orphan, 'the refused join created a room entry');
    assert.equal(orphan.alarmAt, null, 'no alarm for an unborn room');
    assert.deepEqual([...room.storage.keys()].sort(), ['meta'], 'active: only meta');
    await hostLeaves(j.world, j);
    assert.deepEqual([...room.storage.keys()].sort(), ['hostGoneAt', 'meta'], 'host away: meta and when it left');
    await j.world.restartWorker(j.host, 200);
    await j.world.run(1000);
    assert.deepEqual([...room.storage.keys()].sort(), ['meta'], 'host back: the away note is gone');
    await j.world.leave(j.host);
    await j.world.run(1500);
    assert.deepEqual([...room.storage.keys()].sort(), ['meta'], 'ended: only the tombstone');
    assert.ok(room.storage.get('meta').ended);
    assert.deepEqual(j.errors(), []);
  }), { numRuns: RUNS });
});
