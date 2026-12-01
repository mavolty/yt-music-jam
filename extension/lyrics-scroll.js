// Lyrics auto-scroll state machine and line lookup.
//
// Loaded as a classic script in the isolated world between machine.js and
// content.js (never in the main world). Keeps the RAF loop inside the
// machine's state so no timer or manual-scroll hold can outlive a tab switch
// or song change, and returning to the Lyrics tab centers at most once.
(() => {
  const machine = globalThis.ytmJamMachine;

  const HOLD_MS = 4000;
  const TABLE = {
    stopped: { start: 'following' },
    following: { tick: 'following', hold: 'held', stop: 'stopped' },
    held: { tick: 'held', hold: 'held', resume: 'following', stop: 'stopped' }
  };

  function findActiveLine(lines, lyricTime) {
    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].t <= lyricTime) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function createLyricsScroll({
    canRun,
    readIndex,
    onActive,
    onCenter,
    requestFrame = fn => requestAnimationFrame(fn),
    cancelFrame = id => cancelAnimationFrame(id),
    now = () => Date.now(),
    holdMs = HOLD_MS
  }) {
    const state = machine('lyrics-scroll', 'stopped', TABLE);
    let activeIndex = -1;

    function apply(allowCenter, smooth, forceCenter) {
      const idx = readIndex();
      if (idx == null) return;
      const changed = idx !== activeIndex;
      if (changed) {
        activeIndex = idx;
        onActive?.(idx);
      }
      if (allowCenter && idx >= 0 && (changed || forceCenter)) {
        onCenter?.(idx, smooth);
      }
    }

    function step() {
      if (!state.is('following', 'held')) return;
      if (!canRun()) {
        state.go('stop');
        return;
      }
      const raf = requestFrame(step);
      if (state.is('following')) {
        state.go('tick', { raf });
        apply(true, true, false);
      } else if (now() >= state.data.until) {
        state.go('resume', { raf });
        apply(true, true, true);
      } else {
        state.go('tick', { raf, until: state.data.until });
        apply(false, true, false);
      }
    }

    function stop() {
      if (state.is('stopped')) return;
      cancelFrame(state.data.raf);
      state.go('stop');
    }

    function sync() {
      if (!canRun()) {
        stop();
        return;
      }
      if (!state.is('stopped')) return;
      const raf = requestFrame(step);
      state.go('start', { raf });
      apply(true, false, true);
    }

    function userScroll() {
      if (!state.accepts('hold')) return;
      state.go('hold', { raf: state.data.raf, until: now() + holdMs });
    }

    function refresh() {
      sync();
      if (state.is('stopped')) {
        apply(false, false, false);
        return;
      }
      if (state.is('following')) {
        state.go('tick', state.data);
        apply(true, true, false);
      } else if (now() >= state.data.until) {
        state.go('resume', { raf: state.data.raf });
        apply(true, true, true);
      } else {
        state.go('tick', state.data);
        apply(false, true, false);
      }
    }

    function reset() {
      stop();
      activeIndex = -1;
    }

    return {
      sync,
      stop,
      userScroll,
      refresh,
      reset,
      get state() { return state.state; },
      get data() { return state.data; },
      get activeIndex() { return activeIndex; }
    };
  }

  createLyricsScroll.findActiveLine = findActiveLine;
  createLyricsScroll.HOLD_MS = HOLD_MS;
  createLyricsScroll.TABLE = TABLE;
  globalThis.ytmJamLyricsScroll = createLyricsScroll;
})();
