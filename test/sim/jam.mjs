// A running Jam to test against: host A playing the first song, guests joined.
import { createWorld } from './world.mjs';
import { expectedAt } from './check.mjs';

export async function jam({ seed = 1, peers = 2, tabs = [], skews, songs, fetchImpl, play = true } = {}) {
  const world = await createWorld({ seed, peers, tabs, skews, songs, fetchImpl });
  const [host, ...guests] = world.peers;
  const { code } = await world.start(host);
  if (play) world.pick(host, world.songs.songs[1].videoId); // tabs open on song 0
  await world.run(2500);
  for (const g of guests) await world.join(g, code);
  await world.run(4000);
  const jamOf = p => world.stored(p)?.state;
  return {
    world, host, guests, code, peers: world.peers,
    jamOf,
    play: p => jamOf(p)?.play,
    pos: p => { const pl = jamOf(p)?.play; return pl ? expectedAt(pl, world.sim.now) : null; },
    song: id => world.songs.get(id),
    // Everyone's stored play register is the same write.
    agreed() {
      const keys = world.peers.map(p => { const pl = jamOf(p)?.play; return pl ? `${pl.v}|${pl.by}` : null; });
      return keys.every(k => k && k === keys[0]);
    },
    // Every player is on the Jam's song, playing iff the Jam plays.
    following(tolerance = 0.3) {
      return world.peers.every(p => {
        const pl = jamOf(p)?.play;
        const player = world.player(p);
        if (!pl || player.videoId !== pl.videoId) return false;
        if (pl.playing !== !player.paused) return false;
        return !pl.playing || Math.abs(player.time - expectedAt(pl, world.sim.now)) <= tolerance;
      });
    },
    // Eventually every player follows, and keeps following for a second.
    async followsWithin(ms, tolerance = 0.3) {
      let streak = 0;
      const end = world.sim.now + ms;
      while (world.sim.now < end) {
        await world.run(100);
        streak = this.following(tolerance) ? streak + 1 : 0;
        if (streak >= 10) return true;
      }
      return false;
    },
    errors: () => world.sim.errors.map(e => `${e.owner}: ${e.error?.message || e.error}`)
  };
}
