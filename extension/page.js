// Main world: drives YouTube Music's own player.
//
// Loop-free by construction:
//   * User intent is captured only at the input (player bar buttons, keyboard
//     shortcuts, media keys, progress bar, song navigation, queue menus) and
//     sent to the session. It is never inferred from player state, so
//     applying a remote change cannot echo back.
//   * The page converges the player to the session's target: same song, same
//     play state, same position on the shared server clock. Drift is fixed
//     with small playback-rate nudges, large gaps with a seek.
(() => {
  const machine = window.ytmJamMachine;
  delete window.ytmJamMachine;
  const TO_PAGE = 'ytm-jam:to-page';
  const FROM_PAGE = 'ytm-jam:from-page';
  const TICK = 100;
  const SEEK_THRESHOLD = 0.2;
  const SEEK_COOLDOWN = 1500;
  const SEEK_LEARN_STEP = 0.3; // most one seek's miss may move the learned lead (s, before damping)
  const DEADBAND = 0.012;
  const MAX_NUDGE = 0.05;
  const END_HOLD = 0.3;
  const END_GRACE = 5; // seconds before the end in which YTM's "ended" state counts
  const ENDED_AGAIN = 6000; // ms held at the end before reporting it again
  // How long a reported song change waits for the session's answer before the
  // page goes back to the Jam's song. The session adopts every report, so only
  // a lost one goes unanswered: the bridge holds an unsent message for 10 s
  // while the worker restarts, and drops it after.
  const REPORT_WAIT = 12000;
  const PICK_WINDOW = 6000;
  const BLOCKED_AFTER = 4000;

  let target = null; // shared playback target, null when not in a Jam
  let offset = 0; // server clock - local clock, ms
  let role = null;
  // Songs the person navigated to lately, oldest first: { videoId|null, since }
  // (null: the session asked for a step). Every one counts, not just the last:
  // clicking A then B quickly lands A first, and treating A as not chosen
  // would reload the Jam's song and cancel B on its way.
  let picks = [];
  const pick = videoId => { picks = [...picks.filter(p => Date.now() - p.since < PICK_WINDOW), { videoId, since: Date.now() }]; };
  let lastId = null;
  let seekLead = 0.15; // learned: how far ahead to seek so playback lands on time
  let smoothed = 0;

  // Following the Jam's target write, one phase at a time. Data that only
  // means something in one phase travels with it, so leaving a Jam (clear ->
  // idle) or getting a newer write (target -> syncing) leaves no stale flags:
  //   idle      - not in a Jam (picks cleared, rate 1, no barrier spin)
  //   syncing   - have a target write, choosing the phase that matches YTM
  //   loading   - yt-navigate dispatched for target.videoId; retries after 6 s
  //   reporting - local song change sent to the session; gives up after REPORT_WAIT
  //   waiting   - right song, no media yet, before target.at (or paused)
  //   paused    - right song, media ready, target paused
  //   barrier   - right song, media ready, waiting on MessageChannel for target.at
  //   starting  - target playing and target.at reached, waiting for media to flow
  //   blocked   - Chrome blocked autoplay on this write; "press play" shown once
  //   playing   - flowing in sync (rate nudges, or catch-up seek -> seeking)
  //   seeking   - catch-up seek in flight; the only phase that learns seekLead
  //   holding   - held paused at the end of this write; reports ended (+ retries)
  const FOLLOW = {
    idle:      { target: 'syncing' },
    syncing:   { load: 'loading', report: 'reporting', wait: 'waiting', pause: 'paused', barrier: 'barrier', start: 'starting', play: 'playing', hold: 'holding', target: 'syncing', clear: 'idle' },
    loading:   { retry: 'loading', report: 'reporting', loaded: 'syncing', target: 'syncing', clear: 'idle' },
    reporting: { report: 'reporting', expired: 'syncing', target: 'syncing', clear: 'idle' },
    waiting:   { ready: 'syncing', start: 'starting', changed: 'syncing', target: 'syncing', clear: 'idle' },
    paused:    { changed: 'syncing', target: 'syncing', clear: 'idle' },
    barrier:   { due: 'syncing', changed: 'syncing', target: 'syncing', clear: 'idle' },
    starting:  { kick: 'starting', flow: 'playing', hold: 'holding', block: 'blocked', changed: 'syncing', target: 'syncing', clear: 'idle' },
    blocked:   { flow: 'playing', hold: 'holding', changed: 'syncing', target: 'syncing', clear: 'idle' },
    playing:   { seek: 'seeking', hold: 'holding', changed: 'syncing', target: 'syncing', clear: 'idle' },
    seeking:   { settled: 'playing', hold: 'holding', changed: 'syncing', target: 'syncing', clear: 'idle' },
    holding:   { retry: 'holding', changed: 'syncing', target: 'syncing', clear: 'idle' }
  };
  const follow = machine('follow', 'idle', FOLLOW);

  // Progress bar drag: reconcile() yields while the person drags or waits
  // briefly for `change` after release. pointercancel or leaving the Jam
  // ends the drag cleanly; starting a second drag cancels the first's timer.
  const SCRUB = {
    idle: { down: 'dragging' },
    dragging: { up: 'settling', change: 'idle', cancel: 'idle', clear: 'idle' },
    settling: { down: 'dragging', change: 'idle', done: 'idle', clear: 'idle' }
  };
  const scrub = machine('scrub', 'idle', SCRUB);
  function scrubGo(event, data = {}) {
    if (scrub.is('settling') && scrub.data.timer) clearTimeout(scrub.data.timer);
    return scrub.go(event, data);
  }

  const serverNow = () => Date.now() + offset;
  const send = message => document.dispatchEvent(new CustomEvent(FROM_PAGE, { detail: JSON.stringify(message) }));
  const intent = value => send({ type: 'intent', intent: value });
  const toast = text => send({ type: 'toast', text });
  const log = (...args) => console.debug('[jam]', ...args);
  const active = () => Boolean(target?.videoId);
  // A write is named by (v, by): two peers can write the same v at once.
  const writeKey = play => `${play.v}|${play.by}|${play.videoId}`;
  // The write an end or autoplay report reacts to, so the session can drop
  // one that arrives after the Jam has moved on (a worker reading a held end,
  // its retry and YTM's autoplay all at once once it wakes).
  const writeOf = play => ({ v: play.v, by: play.by });
  const inPath = (event, selector) => event.composedPath().some(node => node instanceof Element && node.matches(selector));
  const findInPath = (event, selector) => event.composedPath().find(node => node instanceof Element && node.matches(selector));

  // YouTube Music ships two player bars (an A/B test): the classic
  // ytmusic-player-bar and the newer ytmusic-miniplayer, whose controls also
  // appear at the top of the expanded player page. Both must be captured, or
  // a click there goes straight to YTM and the Jam snaps it back.
  const CONTROL = {
    play: 'ytmusic-player-bar #play-pause-button, .ytmusicPlayerControlsPlayPauseButton',
    next: 'ytmusic-player-bar .next-button, .ytmusicPlayerControlsNextButton',
    prev: 'ytmusic-player-bar .previous-button, .ytmusicPlayerControlsPreviousButton',
    back: '.ytmusicPlayerControlsSeekBackwardButton',
    forward: '.ytmusicPlayerControlsSeekForwardButton',
    progress: 'ytmusic-player-bar #progress-bar, input.ytMusicMiniPlayerProgressBar'
  };

  // ---------- YTM adapter ----------

  const player = () => document.querySelector('#movie_player');
  const video = () => player()?.querySelector('video') || document.querySelector('video');
  const adShowing = () => Boolean(player()?.classList.contains('ad-showing'));
  const playerState = () => player()?.getPlayerState?.();
  const currentId = () => {
    try { return player()?.getVideoData?.()?.video_id || null; } catch { return null; }
  };

  function songMeta(videoId) {
    const data = player()?.getVideoData?.() || {};
    const meta = navigator.mediaSession?.metadata;
    const fresh = data.video_id === videoId;
    const title = (fresh && data.title) || '';
    const artist = (fresh && meta?.title === title && meta.artist) || (fresh && data.author) || '';
    const art = (meta?.title === title && meta.artwork?.at(-1)?.src) || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    return { videoId, title, artist: artist.replace(/ - Topic$/, ''), art };
  }

  function dispatchLoad(videoId, startSeconds) {
    const watchEndpoint = { videoId };
    if (startSeconds > 1) watchEndpoint.startTimeSeconds = Math.floor(startSeconds);
    document.body.dispatchEvent(new CustomEvent('yt-navigate', {
      bubbles: true, composed: true, detail: { endpoint: { watchEndpoint } }
    }));
  }

  function seekRaw(seconds) {
    const v = video();
    if (!v) return;
    v.currentTime = Math.max(0, seconds);
  }

  // The media element knows the length once media loads; YTM's API knows it
  // from the song's metadata before that (a cued, reset or blocked player).
  function songLength() {
    const media = video()?.duration;
    if (Number.isFinite(media) && media > 0) return media;
    const meta = player()?.getDuration?.();
    return Number.isFinite(meta) && meta > 0 ? meta : 0;
  }

  const rawPlay = () => player()?.playVideo?.();
  const rawPause = () => player()?.pauseVideo?.();

  function setRate(rate) {
    const v = video();
    if (v && Math.abs(v.playbackRate - rate) > 0.0005) v.playbackRate = rate;
  }

  // ---------- convergence ----------

  const expectedPos = (now = serverNow()) => (target.playing ? target.pos + (now - target.at) / 1000 : target.pos);
  // YTM's "ended" state lingers after the Jam restarts a song that ended
  // (Play or Previous), so it only counts near the end of the song.
  const atMediaEnd = (dur, expected) => Boolean(dur && (expected > dur - END_HOLD || (playerState() === 0 && expected > dur - END_GRACE)));

  function enterHolding(id, dur) {
    const v = video();
    if (v && !v.paused) rawPause();
    follow.go('hold', { key: writeKey(target), endedAt: Date.now() });
    log('ended', id, expectedPos().toFixed(2), dur);
    intent({ kind: 'ended', of: writeOf(target) });
  }

  // Ask YTM to play. If it stays paused for seconds, Chrome likely blocked
  // autoplay (no click on this page yet): say so once. Pressing play, or any
  // click on the page, unblocks it and the next kick succeeds.
  function kickStuck(key) {
    rawPlay();
    if (video() && !video().paused) {
      if (follow.data.stuckSince) follow.go('kick', { key, stuckSince: 0 });
      return;
    }
    if (!follow.data.stuckSince) {
      follow.go('kick', { key, stuckSince: Date.now() });
      return;
    }
    if (Date.now() - follow.data.stuckSince > BLOCKED_AFTER) {
      follow.go('block', { key });
      log('still paused after start', target.videoId);
      toast('Music not starting on this tab? Press play.');
    }
  }

  function stepPaused(v) {
    if (!v.paused) rawPause();
    if (Math.abs(v.currentTime - target.pos) > 0.25) seekRaw(target.pos);
    setRate(1);
  }

  function stepBarrier(v) {
    // Start barrier: wait paused at the start position, start on the beat.
    if (!v.paused) rawPause();
    if (Math.abs(v.currentTime - target.pos) > 0.05) seekRaw(target.pos);
    armBarrier();
  }

  function stepStarting(v, id) {
    const key = writeKey(target);
    if (!v || v.readyState < 2) {
      // YTM can leave a loaded song unstarted (after a queue runs out, or
      // when Chrome blocks autoplay); it only fetches media once told to play.
      const len = songLength();
      if (len && expectedPos() > len - END_HOLD) return enterHolding(id, len);
      if (!v || v.paused) kickStuck(key);
      else if (follow.data.stuckSince) follow.go('kick', { key, stuckSince: 0 });
      return;
    }
    const now = serverNow();
    const expected = expectedPos(now);
    if (now < target.at) {
      follow.go('changed', { key });
      return classify(v, id);
    }
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    if (atMediaEnd(dur, expected)) return enterHolding(id, dur);
    if (v.paused || playerState() === 2) {
      if (Math.abs(v.currentTime - expected) > 0.15) seekRaw(expected + seekLead);
      kickStuck(key);
      return;
    }
    if (v.seeking || playerState() === 3) {
      if (follow.data.stuckSince) follow.go('kick', { key, stuckSince: 0 });
      return;
    }
    follow.go('flow', { key, lastSeekAt: 0 });
    stepPlaying(v, id);
  }

  function judgePlaying(now, expected, error) {
    // Right after a change a quick re-seek is unnoticeable; later, prefer nudging.
    const threshold = now - target.at < 4000 ? 0.08 : SEEK_THRESHOLD;
    // The cooldown lets a seek settle before judging it; a jump over a second
    // is not settling noise (seeking readings are skipped above).
    if (Math.abs(smoothed) > threshold && (Date.now() - follow.data.lastSeekAt > SEEK_COOLDOWN || Math.abs(error) > 1)) {
      seekRaw(expected + seekLead);
      setRate(1);
      follow.go('seek', { key: writeKey(target), seekAt: Date.now() });
    } else if (Math.abs(smoothed) < DEADBAND) {
      setRate(1);
    } else {
      setRate(1 - Math.max(-MAX_NUDGE, Math.min(MAX_NUDGE, smoothed * 0.8)));
    }
  }

  function stepPlaying(v, id) {
    const key = writeKey(target);
    const now = serverNow();
    const expected = expectedPos(now);
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    if (atMediaEnd(dur, expected)) return enterHolding(id, dur);
    if (now < target.at || v.paused || playerState() === 2) {
      follow.go('changed', { key });
      return classify(v, id);
    }
    if (v.seeking || playerState() === 3) return; // buffering; judge once it plays
    const error = v.currentTime - expected;
    smoothed = smoothed * 0.7 + error * 0.3; // currentTime jitters by ~20 ms
    window.__jamDebug = { error, smoothed, offset, seekLead }; // read by e2e traces
    judgePlaying(now, expected, error);
  }

  // Choose the phase that matches the player for the current target write.
  function classify(v, id) {
    const key = writeKey(target);
    if (id !== target.videoId) {
      if (id && id !== lastId && noticeSongChange(id)) {
        lastId = id;
        follow.go('report', { key, videoId: id, since: Date.now() });
        return;
      }
      lastId = id;
      setRate(1);
      follow.go('load', { key, videoId: target.videoId, since: Date.now() });
      dispatchLoad(target.videoId, expectedPos());
      return;
    }
    lastId = id;
    if (!scrub.is('idle')) return;
    if (!v || v.readyState < 2) {
      const len = songLength();
      if (target.playing && len && expectedPos() > len - END_HOLD) return enterHolding(id, len);
      if (target.playing && serverNow() >= target.at) {
        follow.go('start', { key, stuckSince: 0 });
        return stepStarting(v, id);
      }
      follow.go('wait', { key });
      return;
    }
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    if (!target.playing) {
      follow.go('pause', { key });
      return stepPaused(v);
    }
    const now = serverNow();
    const expected = expectedPos(now);
    if (atMediaEnd(dur, expected)) return enterHolding(id, dur);
    if (now < target.at) {
      follow.go('barrier', { key, at: target.at });
      return stepBarrier(v);
    }
    if (v.paused || playerState() === 2 || v.seeking || playerState() === 3) {
      follow.go('start', { key, stuckSince: 0 });
      return stepStarting(v, id);
    }
    follow.go('play', { key, lastSeekAt: 0 });
    stepPlaying(v, id);
  }

  function reconcile() {
    if (!active() || follow.is('idle') || adShowing()) return;
    const v = video();
    const id = currentId();
    const key = writeKey(target);

    switch (follow.state) {
      case 'syncing':
        return classify(v, id);

      case 'loading':
        if (id === target.videoId) {
          lastId = id;
          follow.go('loaded', { key });
          return classify(v, id);
        }
        if (id && id !== lastId && noticeSongChange(id)) {
          lastId = id;
          follow.go('report', { key, videoId: id, since: Date.now() });
          return;
        }
        lastId = id;
        setRate(1);
        if (Date.now() - follow.data.since >= 6000) {
          follow.go('retry', { key, videoId: target.videoId, since: Date.now() });
          dispatchLoad(target.videoId, expectedPos());
        }
        return;

      case 'reporting':
        if (id === target.videoId) {
          lastId = id;
          follow.go('expired', { key });
          return classify(v, id);
        }
        if (id !== follow.data.videoId) {
          if (id && id !== lastId && noticeSongChange(id)) {
            lastId = id;
            follow.go('report', { key, videoId: id, since: Date.now() });
            return;
          }
          lastId = id;
          follow.go('expired', { key });
          return classify(v, id);
        }
        lastId = id;
        if (Date.now() - follow.data.since >= REPORT_WAIT) {
          follow.go('expired', { key });
          return classify(v, id);
        }
        return;

      case 'waiting':
        if (id !== target.videoId) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        if (v && v.readyState >= 2) {
          follow.go('ready', { key });
          return classify(v, id);
        }
        if (target.playing) {
          const len = songLength();
          if (len && expectedPos() > len - END_HOLD) {
            follow.go('ready', { key });
            return classify(v, id);
          }
          if (serverNow() >= target.at) {
            follow.go('start', { key, stuckSince: 0 });
            return stepStarting(v, id);
          }
        }
        return;

      case 'paused':
        if (id !== target.videoId || !v || v.readyState < 2 || target.playing) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        return stepPaused(v);

      case 'barrier':
        if (id !== target.videoId || !v || v.readyState < 2 || !target.playing) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        if (serverNow() >= target.at || atMediaEnd(Number.isFinite(v.duration) ? v.duration : 0, expectedPos())) {
          follow.go('due', { key });
          return classify(v, id);
        }
        return stepBarrier(v);

      case 'starting':
        if (id !== target.videoId || !target.playing) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        return stepStarting(v, id);

      case 'blocked': {
        if (id !== target.videoId || !target.playing) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        if (!v || v.readyState < 2) {
          const len = songLength();
          if (len && expectedPos() > len - END_HOLD) return enterHolding(id, len);
          if (serverNow() >= target.at && (!v || v.paused)) rawPlay();
          return;
        }
        const now = serverNow();
        const expected = expectedPos(now);
        const dur = Number.isFinite(v.duration) ? v.duration : 0;
        if (atMediaEnd(dur, expected)) return enterHolding(id, dur);
        if (now < target.at) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        if (v.paused || playerState() === 2) {
          if (Math.abs(v.currentTime - expected) > 0.15) seekRaw(expected + seekLead);
          rawPlay();
          return;
        }
        if (v.seeking || playerState() === 3) return;
        follow.go('flow', { key, lastSeekAt: 0 });
        return stepPlaying(v, id);
      }

      case 'playing':
        if (id !== target.videoId || !v || v.readyState < 2 || !target.playing) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        return stepPlaying(v, id);

      case 'seeking': {
        if (id !== target.videoId || !v || v.readyState < 2 || !target.playing) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        const now = serverNow();
        const expected = expectedPos(now);
        const dur = Number.isFinite(v.duration) ? v.duration : 0;
        if (atMediaEnd(dur, expected)) return enterHolding(id, dur);
        if (now < target.at || v.paused || playerState() === 2) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        if (v.seeking || playerState() === 3) return;
        // First clean reading after our catch-up seek: learn how far off it
        // landed. Each step is bounded: a big miss can also mean something
        // else moved the player (a stall, YTM resetting it), and one such
        // reading must not throw the lead off; repeated misses still pull it
        // all the way.
        const error = v.currentTime - expected;
        const miss = Math.max(-SEEK_LEARN_STEP, Math.min(SEEK_LEARN_STEP, error));
        seekLead = Math.min(1.5, Math.max(0, seekLead - miss * 0.7));
        smoothed = error;
        window.__jamDebug = { error, smoothed, offset, seekLead };
        follow.go('settled', { key, lastSeekAt: follow.data.seekAt });
        return judgePlaying(now, expected, error);
      }

      case 'holding':
        // Hold at the end so the session picks what comes next, not each YTM.
        // Staying in `holding` even if YTM's native next resets the player to
        // an unstarted 0:00 prevents kicking the old song back to life (B49).
        if (id !== target.videoId) {
          follow.go('changed', { key });
          return classify(v, id);
        }
        lastId = id;
        if (!scrub.is('idle')) return;
        if (v && !v.paused) rawPause();
        if (Date.now() - follow.data.endedAt > ENDED_AGAIN) {
          // Still held here: the session's answer was lost (its worker restarted,
          // or the port was down). Ask again; the session will not step twice.
          follow.go('retry', { key, endedAt: Date.now() });
          intent({ kind: 'ended', again: true, of: writeOf(target) });
        }
        return;
    }
  }

  function noticeSongChange(id) {
    if (follow.is('reporting') && follow.data.videoId === id) return false;
    const nav = follow.is('loading') ? follow.data : follow.data.prevLoad;
    if (nav && (nav.videoId === id || Date.now() - nav.since < 1500)) return false;
    const recent = picks.filter(p => Date.now() - p.since < PICK_WINDOW);
    const match = recent.findIndex(p => !p.videoId || p.videoId === id);
    const userPicked = match >= 0;
    picks = userPicked ? recent.slice(match + 1) : recent; // later picks may still land
    if (!userPicked && role !== 'host') return false; // guests follow the host's autoplay
    log('song change', id, userPicked ? 'picked' : 'auto');
    const song = songMeta(id);
    intent({ kind: 'song', auto: !userPicked, song, of: writeOf(target) });
    if (!song.title) setTimeout(() => intent({ kind: 'meta', song: songMeta(id) }), 400);
    return true;
  }

  setInterval(reconcile, TICK);

  // Background tabs clamp timers to 1 s, which would wreck a synchronized
  // start. MessageChannel callbacks are not throttled, so spin on them only
  // while `follow` is in `barrier`; leaving `barrier` stops the spin at once.
  const channel = new MessageChannel();
  let spinning = false;
  channel.port1.onmessage = () => {
    spinning = false;
    if (!follow.is('barrier')) return;
    if (serverNow() >= follow.data.at) return reconcile();
    spinning = true;
    channel.port2.postMessage(0);
  };
  function armBarrier() {
    if (spinning) return;
    spinning = true;
    channel.port2.postMessage(0);
  }

  // ---------- input capture ----------

  function block(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  // Keeps seeks inside the song; a target past the end makes reconcile
  // re-seek on every tick while paused.
  function seekBy(delta) {
    const dur = songLength();
    const end = Number.isFinite(dur) && dur > 1 ? dur - 1 : Infinity;
    intent({ kind: 'seek', pos: Math.min(end, Math.max(0, expectedPos() + delta)) });
  }

  // The button shows this player's state, so pressing play on a player that
  // is stuck while the Jam plays means "let me hear it", not "pause everyone".
  // Playing here, inside the click, also satisfies Chrome's autoplay rule.
  // This player's position, only while it holds the Jam's song: a player
  // still loading the next song holds the old one's time.
  const ownPosition = () => (currentId() === target?.videoId ? video()?.currentTime : undefined);

  function togglePlay() {
    const v = video();
    const dur = songLength();
    // Held at the end (or YTM reached the end before the next tick): Play
    // restarts from 0:00, as in YTM.
    if (follow.is('holding') || (target.playing && (!v || v.paused) && atMediaEnd(dur, expectedPos()))) {
      intent({ kind: 'play', pos: 0 });
      return;
    }
    const rightSong = currentId() === target.videoId;
    if (!target.playing) {
      intent({ kind: 'play', pos: rightSong && v && v.readyState >= 2 ? v.currentTime : undefined });
      return;
    }
    // The Jam plays. The button shows Pause exactly when the video plays, in
    // whatever phase (a start still seeking or buffering included), and then
    // pressing it pauses everyone. A paused player (loading, at the barrier,
    // blocked) shows Play, so pressing it never pauses the Jam.
    if (v && !v.paused) {
      intent({ kind: 'pause', pos: rightSong ? v.currentTime : undefined });
      return;
    }
    if (follow.is('blocked') || serverNow() > target.at + 1000) rawPlay();
  }

  addEventListener('click', event => {
    if (!active() || !event.isTrusted) return;
    if (inPath(event, CONTROL.play)) {
      block(event);
      togglePlay();
    } else if (inPath(event, CONTROL.next)) {
      block(event);
      intent({ kind: 'next' });
    } else if (inPath(event, CONTROL.prev)) {
      block(event);
      intent({ kind: 'prev' });
    } else if (inPath(event, CONTROL.back)) {
      block(event);
      seekBy(-10);
    } else if (inPath(event, CONTROL.forward)) {
      block(event);
      seekBy(30);
    }
  }, true);

  addEventListener('keydown', event => {
    if (!active() || !event.isTrusted || event.ctrlKey || event.metaKey || event.altKey) return;
    const path = event.composedPath();
    if (path.some(node => node.id === 'ytm-jam-root')) return; // typing in the Jam panel
    const origin = path[0];
    // The miniplayer's progress bar is a native <input> that keeps focus
    // after a click; shortcuts must still work there.
    const typing = origin instanceof HTMLElement && !origin.matches(CONTROL.progress)
      && (origin.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(origin.tagName));
    if (typing) return;
    const { key, shiftKey } = event;
    if (key === ' ' || key === ';') {
      block(event);
      togglePlay();
    } else if (key === 'j' || (shiftKey && key === 'N')) {
      block(event);
      intent({ kind: 'next' });
    } else if (key === 'k' || (shiftKey && key === 'P')) {
      block(event);
      intent({ kind: 'prev' });
    } else if (key === 'l' || (shiftKey && (key === 'ArrowRight' || key === 'ArrowLeft'))) {
      block(event);
      seekBy(key === 'ArrowLeft' ? -10 : 10);
    }
  }, true);

  // Progress bar: YTM seeks live while dragging; `change` fires only for the
  // user's final value, and that becomes the Jam's position.
  addEventListener('pointerdown', event => {
    if (active() && event.isTrusted && inPath(event, CONTROL.progress) && scrub.is('idle', 'settling')) scrubGo('down');
  }, true);
  addEventListener('pointerup', () => {
    if (!scrub.is('dragging')) return;
    const timer = setTimeout(() => {
      if (scrub.is('settling') && scrub.data.timer === timer) scrubGo('done');
    }, 400);
    scrubGo('up', { timer });
  }, true);
  addEventListener('pointercancel', () => {
    if (scrub.is('dragging')) scrubGo('cancel');
  }, true);
  addEventListener('change', event => {
    const slider = active() && findInPath(event, CONTROL.progress);
    if (!slider) return;
    if (!scrub.is('idle')) scrubGo('change');
    // The slider holds the chosen second (a string on the miniplayer's
    // <input>); the video may not have seeked yet.
    const pos = slider.value === '' ? NaN : Number(slider.value);
    if (Number.isFinite(pos)) intent({ kind: 'seek', pos });
  }, true);

  // Media keys and OS controls. YTM re-registers handlers constantly, so the
  // registration itself is wrapped.
  const mediaSession = navigator.mediaSession;
  if (mediaSession?.setActionHandler) {
    const original = mediaSession.setActionHandler.bind(mediaSession);
    const routes = {
      play: () => intent({ kind: 'play', pos: ownPosition() }),
      pause: () => intent({ kind: 'pause', pos: ownPosition() }),
      nexttrack: () => intent({ kind: 'next' }),
      previoustrack: () => intent({ kind: 'prev' }),
      seekto: details => intent({ kind: 'seek', pos: details.seekTime }),
      seekforward: () => seekBy(10),
      seekbackward: () => seekBy(-10)
    };
    mediaSession.setActionHandler = (action, handler) => {
      if (!routes[action] || !handler) return original(action, handler);
      return original(action, details => (active() ? routes[action](details) : handler(details)));
    };
  }

  // Every "play this song" click goes through YTM's shared navigator. Our own
  // loads go through it too, so those are skipped by videoId.
  (function hookNavigator() {
    const navigator = document.querySelector('ytmusic-app')?.inst?.navigator;
    if (!navigator?.navigate) return setTimeout(hookNavigator, 250);
    if (navigator.navigate.__jam) return;
    const original = navigator.navigate;
    navigator.navigate = function (endpoint, ...rest) {
      try {
        const command = endpoint?.toCommand?.() || endpoint;
        const watch = command?.watchEndpoint;
        const loadingId = follow.is('loading') ? follow.data.videoId : null;
        if (watch && active() && watch.videoId !== loadingId) pick(watch.videoId || null);
      } catch {}
      return original.call(this, endpoint, ...rest);
    };
    navigator.navigate.__jam = true;
  })();

  // "Add to queue" / "Play next" feed the Jam queue instead of YTM's own.
  // A song menu opened with its ⋮ button is anchored to that button, inside
  // the song's row. One opened with a right-click is anchored to a floating
  // point instead, so the row is remembered at the right-click.
  const ROW = 'ytmusic-responsive-list-item-renderer, ytmusic-two-row-item-renderer, ytmusic-player-queue-item';
  let menuRow = null;
  addEventListener('contextmenu', event => {
    if (event.isTrusted) menuRow = findInPath(event, ROW) || null;
  }, true);

  addEventListener('click', event => {
    if (!active() || !event.isTrusted) return;
    const item = event.composedPath().find(node => node instanceof Element && node.tagName === 'YTMUSIC-MENU-SERVICE-ITEM-RENDERER');
    const endpoint = item?.data?.serviceEndpoint?.queueAddEndpoint;
    if (!endpoint) return;
    block(event);
    const dropdown = findInPath(event, 'tp-yt-iron-dropdown') || document.querySelector('ytmusic-popup-container tp-yt-iron-dropdown');
    const anchored = dropdown?.positionTarget?.closest?.(ROW);
    dropdown?.close?.();
    const videoId = endpoint.queueTarget?.videoId;
    if (!videoId) return toast('Only single songs can go in the Jam queue for now.');
    const row = [anchored, menuRow].find(candidate => rowHolds(candidate, videoId));
    menuRow = null;
    const next = endpoint.queueInsertPosition === 'INSERT_AFTER_CURRENT_VIDEO';
    const song = rowMeta(row, videoId);
    intent({ kind: 'enqueue', next, song }); // untitled: the session asks for it (meta-request)
    toast(next ? 'Playing next in your Jam' : 'Added to your Jam queue');
  }, true);

  function rowHolds(row, videoId) {
    let found = false;
    if (row?.data) walk(row.data, node => (found = node.videoId === videoId) || undefined);
    return found;
  }

  const runsText = text => (Array.isArray(text?.runs) ? text.runs.map(r => r.text || '').join('') : text?.simpleText || '').trim();
  // The artist is the run linking to an artist or channel page. A line of
  // several runs without one ("Song • Someone • Album", in the page's
  // language) cannot be read safely; the artist is then left for the
  // session's lookup to fill. A single run (Up next's byline) is the artist.
  const ARTIST_PAGES = ['MUSIC_PAGE_TYPE_ARTIST', 'MUSIC_PAGE_TYPE_USER_CHANNEL'];
  const artistRun = text => {
    const runs = Array.isArray(text?.runs) ? text.runs : [];
    const linked = runs.find(r => ARTIST_PAGES.includes(r.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType));
    return (linked || (runs.length === 1 ? runs[0] : null))?.text?.trim() || '';
  };

  // Rows come in three shapes: search and list rows (flexColumns), shelf
  // cards (title, subtitle) and the player page's Up next (title, byline).
  function rowMeta(row, videoId) {
    const data = row?.data || {};
    const column = i => data.flexColumns?.[i]?.musicResponsiveListItemFlexColumnRenderer?.text;
    const text = selector => row?.querySelector?.(selector)?.textContent?.trim() || '';
    const title = runsText(column(0)) || runsText(data.title) || text('.title') || text('.song-title');
    const artist = artistRun(column(1)) || artistRun(data.shortBylineText) || artistRun(data.longBylineText) || artistRun(data.subtitle);
    const thumbs = data.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || data.thumbnail?.thumbnails
      || data.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails;
    const art = thumbs?.at(-1)?.url || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    return { videoId, title, artist: artist.replace(/ - Topic$/, ''), art };
  }

  // Title and artist of any song, from YouTube Music's own API, for the
  // session's meta-request. Sent as `meta`; the session fills every queued
  // copy of the song that lacks them.
  const META_RETRY = [0, 1000, 3000, 8000, 20000, 60000, 120000]; // ms before each attempt
  const metaInFlight = new Set();
  const metaAgain = new Set(); // asked again while a lookup ran: retry from the start if it fails
  async function fillMeta(videoId) {
    if (metaInFlight.has(videoId)) return void metaAgain.add(videoId);
    metaInFlight.add(videoId);
    let named = false;
    try {
      for (const wait of META_RETRY) {
        if (wait) await new Promise(resolve => setTimeout(resolve, wait));
        const context = window.ytcfg?.get?.('INNERTUBE_CONTEXT');
        const info = parseNextResponse(context ? await ytmPost('/youtubei/v1/next?prettyPrint=false', { context, videoId }) : null, videoId);
        if (info.title) {
          named = true;
          return intent({ kind: 'meta', song: { videoId, title: info.title, artist: info.artist.replace(/ - Topic$/, '') } });
        }
      }
    } finally {
      metaInFlight.delete(videoId);
      if (metaAgain.delete(videoId) && !named) fillMeta(videoId);
    }
  }

  // ---------- YTM lyrics ----------

  const YTM_FETCH_TIMEOUT = 8000;
  const DURATION_WAIT_MS = 8000;

  async function ytmPost(path, body) {
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(YTM_FETCH_TIMEOUT)
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  function walk(root, visitor) {
    const stack = [root];
    const seen = new WeakSet(); // page objects (a row's data) may hold cycles
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (visitor(node) === true) return;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      } else {
        for (const val of Object.values(node)) {
          if (val && typeof val === 'object') stack.push(val);
        }
      }
    }
  }

  function parseLengthText(text) {
    if (typeof text !== 'string') return null;
    const parts = text.trim().split(':').map(Number);
    if (parts.length < 2 || parts.length > 3 || parts.some(n => !Number.isFinite(n) || n < 0)) return null;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }

  function parseNextResponse(data, videoId) {
    if (!data) return { browseId: null, isVideo: false, duration: null, title: '', artist: '' };
    let browseId = null;
    let musicVideoType = null;
    let duration = null;
    let title = '';
    let artist = '';
    walk(data, node => {
      if (!browseId && typeof node.browseId === 'string' && node.browseId.startsWith('MPLY')) {
        browseId = node.browseId;
      }
      if (!musicVideoType && node.currentVideoEndpoint?.watchEndpoint?.videoId === videoId) {
        walk(node.currentVideoEndpoint, sub => {
          if (typeof sub.musicVideoType === 'string') {
            musicVideoType = sub.musicVideoType;
            return true;
          }
        });
      }
      const panel = node.playlistPanelVideoRenderer;
      if (panel && panel.videoId === videoId) {
        if (!title && Array.isArray(panel.title?.runs)) title = panel.title.runs.map(r => r.text).join('').trim();
        if (!artist && Array.isArray(panel.shortBylineText?.runs)) artist = panel.shortBylineText.runs[0]?.text?.trim() || '';
        if (!artist && Array.isArray(panel.longBylineText?.runs)) artist = panel.longBylineText.runs[0]?.text?.trim() || '';
        if (duration == null) {
          const len = panel.lengthText?.runs?.map(r => r.text).join('') || panel.lengthText?.simpleText;
          duration = parseLengthText(len);
        }
        if (!musicVideoType) {
          walk(panel, sub => {
            if (typeof sub.musicVideoType === 'string') {
              musicVideoType = sub.musicVideoType;
              return true;
            }
          });
        }
      }
    });
    // Only the current song's type counts; Up next holds other songs' types.
    const type = musicVideoType || '';
    const isVideo = /OMV|UGC/.test(type);
    return { browseId, isVideo, duration, title, artist };
  }

  function extractPlainLyrics(data) {
    let text = null;
    walk(data, node => {
      const runs = node.musicDescriptionShelfRenderer?.description?.runs;
      if (Array.isArray(runs) && runs.length) {
        const joined = runs.map(r => r.text || '').join('');
        if (joined.trim()) {
          text = joined;
          return true;
        }
      }
    });
    return text;
  }

  function extractTimedLyrics(data) {
    let lines = null;
    walk(data, node => {
      const list = node.timedLyricsModel?.lyricsData?.timedLyricsData;
      if (!Array.isArray(list) || !list.length) return;
      const parsed = [];
      for (const item of list) {
        const ms = item?.cueRange?.startTimeMilliseconds;
        const start = ms == null ? NaN : Number(ms);
        if (!Number.isFinite(start) || typeof item?.lyricLine !== 'string') return;
        parsed.push({ t: start / 1000, text: item.lyricLine });
      }
      lines = parsed;
      return true;
    });
    return lines;
  }

  async function waitForDuration(videoId) {
    const deadline = Date.now() + DURATION_WAIT_MS;
    while (Date.now() < deadline) {
      if (target?.videoId && target.videoId !== videoId) return null;
      if (currentId() === videoId && !adShowing()) {
        const v = video();
        if (v && Number.isFinite(v.duration) && v.duration > 0) return v.duration;
        const d = player()?.getDuration?.();
        if (Number.isFinite(d) && d > 0) return d;
      }
      await new Promise(r => setTimeout(r, 250));
    }
    return null;
  }

  async function fetchYtmLyrics(videoId) {
    try {
      const context = window.ytcfg?.get?.('INNERTUBE_CONTEXT');
      const durationPromise = waitForDuration(videoId);
      const nextData = context ? await ytmPost('/youtubei/v1/next?prettyPrint=false', { context, videoId }) : null;
      const info = parseNextResponse(nextData, videoId);

      let ytmPlain = null;
      let ytmTimed = null;
      if (context && info.browseId) {
        const androidContext = {
          ...context,
          client: { ...context.client, clientName: 'ANDROID_MUSIC', clientVersion: '7.21.50' }
        };
        const [plainData, timedData] = await Promise.all([
          ytmPost('/youtubei/v1/browse?prettyPrint=false', { context, browseId: info.browseId }),
          ytmPost('/youtubei/v1/browse?prettyPrint=false', { context: androidContext, browseId: info.browseId })
        ]);
        ytmPlain = extractPlainLyrics(plainData);
        ytmTimed = extractTimedLyrics(timedData);
      }

      const videoDuration = await durationPromise;
      const duration = videoDuration ?? info.duration;
      send({
        type: 'lyrics-ytm-result',
        videoId,
        duration,
        isVideo: info.isVideo,
        ytmTimed,
        ytmPlain,
        title: info.title,
        artist: info.artist
      });
    } catch {
      send({
        type: 'lyrics-ytm-result',
        videoId,
        duration: null,
        isVideo: false,
        ytmTimed: null,
        ytmPlain: null,
        title: '',
        artist: ''
      });
    }
  }

  // ---------- session messages ----------

  document.addEventListener(TO_PAGE, event => {
    const message = JSON.parse(event.detail);
    if (message.type === 'target') {
      target = message.play?.videoId ? message.play : null;
      offset = message.offset ?? offset;
      role = message.role;
      if (!target) {
        setRate(1);
        picks = [];
        smoothed = 0;
        if (!scrub.is('idle')) scrubGo('clear');
        if (!follow.is('idle')) follow.go('clear');
      } else {
        const key = writeKey(target);
        if (follow.is('idle')) {
          lastId = currentId();
          follow.go('target', { key });
        } else if (follow.data.key !== key) {
          // Same song already loading: keep its in-flight 6 s guard. If a
          // different song arrives mid-load, carry the prior load's settle
          // window so our own navigation landing does not echo back (B11).
          if (!(follow.is('loading') && follow.data.videoId === target.videoId)) {
            const prevLoad = follow.is('loading') ? { videoId: follow.data.videoId, since: follow.data.since } : follow.data.prevLoad;
            follow.go('target', prevLoad ? { key, prevLoad } : { key });
          }
        }
      }
      reconcile();
    } else if (message.type === 'native') {
      log('native', message.cmd);
      pick(null); // the session asked for this step
      // A step from a song YTM already left, or from one that ran to its
      // end by itself (YTM's autoplay is on its way to the next one), would
      // step past the song YTM moved to.
      if (message.cmd === 'next') {
        const moved = message.from && currentId() !== message.from;
        if (!moved && !video()?.ended) player()?.nextVideo?.();
      }
      else player()?.previousVideo?.();
    } else if (message.type === 'seed') {
      const v = video();
      const id = currentId();
      if (id && !adShowing()) intent({ kind: 'seed', song: songMeta(id), playing: v ? !v.paused : false, pos: v?.currentTime || 0 });
    } else if (message.type === 'lyrics-ytm' && message.videoId) {
      fetchYtmLyrics(message.videoId);
    } else if (message.type === 'meta-request' && typeof message.videoId === 'string') {
      fillMeta(message.videoId);
    }
  });

  send({ type: 'hello' });
})();
