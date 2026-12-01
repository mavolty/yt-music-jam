// Invariants of a Jam, checked against a running world. monitor() samples
// every 100 ms of virtual time; settle() checks convergence once the world
// has been left alone. Each violation names the invariant, the peer and the
// virtual time, so a shrunk fast-check counterexample reads as a bug report.

const LIVENESS_MS = 10000; // longest a player may fail to follow a playing Jam
const DRIFT_MAX = 0.25; // seconds a flowing player may stay off the Jam's position
const DRIFT_HOLD_MS = 3000;
const PAST_END_S = 8; // seconds a "playing" Jam may stay past the song's end
const QUIET_KINDS = new Set(['ended', 'seed', 'meta']);

export const songOf = (world, id) => world.songs.get(id);
export const expectedAt = (play, now) => (play.playing ? play.pos + (now - play.at) / 1000 : play.pos);
const key = play => (play ? `${play.v}|${play.by}` : 'none');

export function isLive(world, peer) {
  return Boolean(peer.worker && peer.ws?.readyState === 1 && peer.session.get('jam') && peer.panel.jam?.status !== 'ended');
}

export function monitor(world, { liveness = true, drift = true, echo = true } = {}) {
  const { sim } = world;
  const violations = [];
  const stats = { maxDrift: 0, samples: 0, toasts: 0 };
  const seenPlays = new Map(); // "v|by" -> JSON of the play
  const per = new Map();
  const report = (rule, peer, detail) => {
    if (violations.length < 50) violations.push({ rule, peer: peer?.label, at: sim.now, detail });
  };
  for (const peer of world.peers) per.set(peer, { blockedSince: null, toastKeys: new Set(), hearKey: null, hearSince: 0, stuckSince: null, stuckKey: null, driftSince: null, lastV: -1, code: null, gone: new Set(), intentsSeen: 0, toastSeen: 0 });

  let machineSeen = 0;
  function sample() {
    stats.samples++;
    // illegal-transition: no machine is ever sent an event its state does
    // not list. Every transition must be one somebody designed.
    for (const rec of world.machineLog.slice(machineSeen)) {
      if (rec.kind === 'refused') report('illegal-transition', null, `${rec.owner} ${rec.name}: ${rec.from} --${rec.event}--> (none)`);
      // dead-worker-ran: the simulation must stop a stopped worker entirely.
      if (rec.dead) report('dead-worker-ran', null, `${rec.owner} ${rec.name}: ${rec.from} --${rec.event}--> after the worker stopped`);
    }
    machineSeen = world.machineLog.length;
    const now = sim.now;
    for (const peer of world.peers) {
      const s = per.get(peer);
      const stored = peer.session.get('jam');
      // Version order and uniqueness.
      if (stored?.session?.code !== s.code) { s.code = stored?.session?.code; s.lastV = -1; s.gone = new Set(); }
      const play = stored?.state?.play;
      // A rejoined worker persists an empty state until its first merge
      // re-learns the Jam, so its tombstone tracking restarts when that fresh,
      // play-less state is seen (a same-code rejoin's null-storage window can
      // be shorter than one sampling tick).
      if (!play) s.gone = new Set();
      if (play) {
        if (play.v < s.lastV) report('lamport-monotone', peer, `v went ${s.lastV} -> ${play.v}`);
        s.lastV = Math.max(s.lastV, play.v);
        const k = `${s.code}|${key(play)}`;
        const body = JSON.stringify(play);
        if (seenPlays.has(k) && seenPlays.get(k) !== body) report('version-unique', peer, `two plays share ${k}: ${seenPlays.get(k)} vs ${body}`);
        else seenPlays.set(k, body);
      }
      // Queue tombstones only grow and always win.
      if (stored?.state) {
        const gone = new Set(Object.keys(stored.state.gone || {}));
        for (const id of s.gone) if (!gone.has(id)) report('tombstone-monotone', peer, `forgot removal of ${id}`);
        for (const id of Object.keys(stored.state.items || {})) if (gone.has(id)) report('tombstone-wins', peer, `removed item ${id} is queued`);
        s.gone = gone;
      }
      // No echo: an intent needs a person behind it.
      if (echo) {
        for (const rec of peer.intents.slice(s.intentsSeen)) {
          const { intent } = rec;
          const since = rec.at - rec.lastInput;
          const role = stored?.session?.role;
          const ok = QUIET_KINDS.has(intent.kind)
            || (intent.kind === 'song' && (role === 'host' || since <= 8000)) // the host's YTM steps for the Jam
            || since <= 2500;
          if (!ok) report('no-echo', peer, `${JSON.stringify(intent)} ${since} ms after input`);
        }
        s.intentsSeen = peer.intents.length;
      }
      for (const t of peer.panel.toasts.slice(s.toastSeen)) if (/not starting/.test(t.text)) {
        stats.toasts++;
        s.toastKeys.add(key(peer.panel.target));
        const blockedThen = peer.tab.opts.strictAutoplay && !(peer.tab.activatedAt <= t.at);
        if (!blockedThen && !peer.tab.opts.cueChance) report('toast-false-positive', peer, t.text);
      }
      s.toastSeen = peer.panel.toasts.length;

      const target = peer.panel.target;
      const live = isLive(world, peer) && peer.bridge && !peer.tab.dead;
      if (s.ws !== peer.ws) { s.ws = peer.ws; s.wsSince = now; }
      const connected = live && !peer.ws.conn?.dead && now - s.wsSince > 3000; // a fresh socket is still catching up
      const song = target && songOf(world, target.videoId);
      // Never "playing" far past the end while the host is around.
      const hostLive = world.peers.some(p => p.session.get('jam')?.session?.role === 'host' && isLive(world, p) && !p.ws.conn?.dead);
      if (connected && hostLive && target?.playing && song && expectedAt(target, now) > song.duration + 1) {
        s.pastEndSince ??= now;
        if (now - s.pastEndSince > PAST_END_S * 1000) {
          report('not-past-end', peer, `${target.videoId} at ${expectedAt(target, now).toFixed(1)} of ${song.duration.toFixed(1)}`);
          s.pastEndSince = now;
        }
      } else s.pastEndSince = null;
      // Liveness: a playing Jam is heard on every live tab.
      const player = world.player(peer);
      const blocked = peer.tab.opts.strictAutoplay && !peer.tab.activated;
      const exp = target ? expectedAt(target, now) : 0;
      const shouldPlay = live && target?.playing && song && exp > 3 && exp < song.duration - 3 && !blocked;
      const hearing = player.videoId === target?.videoId && !player.paused && (player.state === 1 || player.state === 3);
      // A tab Chrome blocks must say so, or its person never knows to click.
      const blockedPlaying = live && target?.playing && song && exp > 3 && exp < song.duration - 3 && blocked && !hearing;
      if (blockedPlaying) {
        if (s.blockedKey !== key(target)) { s.blockedKey = key(target); s.blockedSince = now; }
        if (now - s.blockedSince > 10000 && !s.toastKeys.has(key(target))) {
          report('toast-missing', peer, `blocked tab silent for ${((now - s.blockedSince) / 1000).toFixed(0)} s`);
          s.blockedSince = now;
        }
      } else { s.blockedSince = null; s.blockedKey = null; }
      if (shouldPlay && !hearing) {
        if (s.stuckKey !== key(target)) { s.stuckKey = key(target); s.stuckSince = now; }
        if (liveness && now - s.stuckSince > LIVENESS_MS) {
          report('liveness', peer, `Jam plays ${target.videoId}@${exp.toFixed(1)} but player is ${JSON.stringify(player)}`);
          s.stuckSince = now; // report again only after another full window
        }
      } else {
        s.stuckKey = null;
        s.stuckSince = null;
      }
      // Drift once a player has followed this write for 5 s.
      if (!(shouldPlay && hearing) || s.hearKey !== key(target)) { s.hearKey = shouldPlay && hearing ? key(target) : null; s.hearSince = now; }
      if (drift && shouldPlay && hearing && player.state === 1 && now - s.hearSince > 5000 && peer.tab.model.stallUntil < now - 3000) {
        const err = Math.abs(player.time - exp);
        stats.maxDrift = Math.max(stats.maxDrift, err);
        if (err > DRIFT_MAX) {
          s.driftSince ??= now;
          if (now - s.driftSince > DRIFT_HOLD_MS + (peer.tab.opts.hidden ? 2000 : 0)) {
            report('drift', peer, `${err.toFixed(3)} s off on ${target.videoId}`);
            s.driftSince = now;
          }
        } else s.driftSince = null;
      } else s.driftSince = null;
    }
    if (world.relay.log.dropped.length) {
      report('frame-size', null, `relay dropped ${world.relay.log.dropped.length} frames, largest ${Math.max(...world.relay.log.dropped.map(d => d.size))} chars`);
      world.relay.log.dropped.length = 0;
    }
    for (const e of sim.errors.splice(0)) report('no-exception', null, `${e.owner}: ${e.error?.stack?.split('\n').slice(0, 2).join(' / ') || e.error}`);
  }

  const handle = { stopped: false };
  const tick = () => {
    if (handle.stopped) return;
    sample();
    sim.after(100, tick, 'monitor');
  };
  sim.after(100, tick, 'monitor');
  return { violations, stats, stop() { handle.stopped = true; sample(); } };
}

// After the world is left alone: everyone live agrees on everything.
export function converged(world) {
  const problems = [];
  for (const p of world.peers) if (p.ws?.readyState === 1 && p.ws.conn?.dead) problems.push(`${p.label} still on a dead connection (half-open), never reconnected`);
  const live = world.peers.filter(p => isLive(world, p));
  const codes = new Set(live.map(p => p.session.get('jam').session.code));
  if (codes.size > 1) problems.push(`peers in different Jams: ${[...codes]}`);
  // The queue as people see it: its sequence, and each song's title.
  const queueOf = s => Object.values(s.items).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)).map(i => [i.id, i.title, i.artist]);
  const view = p => {
    const s = p.session.get('jam').state;
    return JSON.stringify({ play: s.play, queue: queueOf(s), gone: Object.keys(s.gone).sort(), shift: s.lyricsShift });
  };
  const views = new Map(live.map(p => [p.label, view(p)]));
  if (new Set(views.values()).size > 1) problems.push(`state differs: ${[...views].map(([l, v]) => `${l}=${v.slice(0, 160)}`).join(' || ')}`);
  const names = new Map(live.map(p => [p.label, JSON.stringify(Object.entries(p.session.get('jam').state.names).sort())]));
  if (new Set(names.values()).size > 1) problems.push(`names differ: ${[...names].map(([l, v]) => `${l}=${v}`).join(' ')}`);
  const chats = new Map(live.map(p => [p.label, JSON.stringify(p.panel.chat.map(m => m.id))]));
  if (new Set(chats.values()).size > 1) problems.push(`chat differs: ${[...chats].map(([l, v]) => `${l}=${v.length}`).join(' ')}`);
  for (const p of live) {
    const others = live.filter(o => o !== p).length;
    const partners = p.panel.jam?.partners?.length ?? -1;
    if (partners !== others) problems.push(`${p.label} shows ${partners} partners, ${others} live`);
  }
  // queue-titled: every queued song ends up named, with its own name.
  for (const p of live) {
    for (const [id, title, artist] of queueOf(p.session.get('jam').state)) {
      const song = songOf(world, p.session.get('jam').state.items[id].videoId);
      if (!title) problems.push(`${p.label} queue item ${id.slice(0, 8)} (${song?.videoId}) has no title`);
      else if (song && (title !== song.title || artist !== song.author)) problems.push(`${p.label} queue item ${song.videoId} named "${title}" / "${artist}", not "${song.title}" / "${song.author}"`);
    }
    const shown = (p.panel.jam?.queue || []).map(i => i.id).join();
    if (shown !== queueOf(p.session.get('jam').state).map(([id]) => id).join()) problems.push(`${p.label} panel shows the queue in another order than its state`);
  }
  const now = world.sim.now;
  for (const p of live) {
    const play = p.session.get('jam').state.play;
    if (!play) continue;
    const player = world.player(p);
    const song = songOf(world, play.videoId);
    const exp = expectedAt(play, now);
    if (now - play.at < 8000) continue; // still starting a change
    if (p.tab.model.stallUntil > now - 3000) continue; // catching up after a buffering stall
    const atEnd = song && exp > song.duration - 1;
    if (player.videoId !== play.videoId) problems.push(`${p.label} player on ${player.videoId}, Jam on ${play.videoId}`);
    else if (!atEnd && play.playing && (p.tab.opts.strictAutoplay && !p.tab.activated) === false && player.paused) problems.push(`${p.label} paused while the Jam plays ${play.videoId}@${exp.toFixed(1)}`);
    else if (!play.playing && !player.paused) problems.push(`${p.label} playing while the Jam is paused`);
    else if (!atEnd && play.playing && !player.paused && Math.abs(player.time - exp) > 1) problems.push(`${p.label} ${Math.abs(player.time - exp).toFixed(2)} s off`);
  }
  return problems;
}
