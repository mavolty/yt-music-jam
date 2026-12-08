// Content script's port to the background service worker, and its outbox for
// messages sent while the worker is restarting.
//
// Loaded as a classic script in the isolated world between machine.js and
// content.js (never in the main world). Leaves its factory on globalThis.
(() => {
  const machine = globalThis.ytmJamMachine;

  const OUTBOX_MAX = 50;
  const OUTBOX_MAX_AGE = 10000;
  const RETRY_MS = [200, 400, 800, 2000];

  const TABLE = {
    waiting: { open: 'connected', fail: 'waiting', invalidate: 'invalidated' },
    connected: { drop: 'waiting', invalidate: 'invalidated' },
    invalidated: {}
  };

  function isInvalidated(error) {
    return !chrome.runtime?.id || /context invalidated/i.test(error?.message || '');
  }

  function createBridge({ name = 'ytm-jam', onMessage, onPort, onInvalidate } = {}) {
    const outbox = []; // { message, at }
    const state = machine('bridge', 'waiting', TABLE, { timer: 0, attempt: 0 });

    // The extension was reloaded, updated or removed: this content script is
    // cut off for good (Chrome never reconnects it), so say so once.
    function invalidate() {
      if (state.is('invalidated')) return;
      outbox.length = 0;
      state.go('invalidate');
      onInvalidate?.();
    }

    function prune(now) {
      while (outbox.length && now - outbox[0].at >= OUTBOX_MAX_AGE) outbox.shift();
    }

    function enqueue(message, at) {
      // Every reconnect sends its own hello, so queueing another would double-push.
      if (message?.type === 'hello') return;
      const now = Date.now();
      prune(now);
      if (now - at >= OUTBOX_MAX_AGE) return;
      while (outbox.length >= OUTBOX_MAX) outbox.shift();
      outbox.push({ message, at });
    }

    function scheduleRetry(event, attempt) {
      if (state.is('waiting') && state.data.timer) clearTimeout(state.data.timer);
      const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)];
      const timer = setTimeout(() => {
        if (state.is('waiting') && state.data.timer === timer) dial();
      }, delay);
      state.go(event, { timer, attempt });
    }

    function onDrop(port, error) {
      if (!state.is('connected') || state.data.port !== port) return;
      const nextAttempt = state.data.heard ? 0 : state.data.attempt + 1;
      try { port.disconnect?.(); } catch {}
      onPort?.(null);
      if (isInvalidated(error)) {
        invalidate();
        return;
      }
      scheduleRetry('drop', nextAttempt);
    }

    function flush(port) {
      while (outbox.length && state.is('connected') && state.data.port === port) {
        const item = outbox[0];
        if (Date.now() - item.at >= OUTBOX_MAX_AGE) {
          outbox.shift();
          continue;
        }
        try {
          port.postMessage(item.message);
          outbox.shift();
        } catch (error) {
          // Leave item at the head with its original `at` so the 10 s age limit holds.
          onDrop(port, error);
          return;
        }
      }
    }

    function dial() {
      if (!state.is('waiting')) return;
      if (state.data.timer) clearTimeout(state.data.timer);
      if (!chrome.runtime?.id) {
        invalidate();
        return;
      }
      const attempt = state.data.attempt || 0;
      let port;
      try {
        port = chrome.runtime.connect({ name });
      } catch (error) {
        if (isInvalidated(error)) {
          invalidate();
        } else {
          scheduleRetry('fail', attempt + 1);
        }
        return;
      }
      port.onMessage.addListener(message => {
        if (!state.is('connected') || state.data.port !== port) return;
        state.data.heard = true;
        onMessage?.(message);
      });
      port.onDisconnect.addListener(() => {
        if (!state.is('connected') || state.data.port !== port) return;
        onDrop(port);
      });
      state.go('open', { port, attempt, heard: false });
      onPort?.(port);
      try {
        port.postMessage({ type: 'hello' });
      } catch (error) {
        onDrop(port, error);
        return;
      }
      flush(port);
    }

    function post(message) {
      if (state.is('invalidated')) return false;
      if (state.is('connected')) {
        const port = state.data.port;
        try {
          port.postMessage(message);
          return true;
        } catch (error) {
          onDrop(port, error);
          if (state.is('invalidated')) return false;
        }
      }
      enqueue(message, Date.now());
      return false;
    }

    dial();

    return {
      post,
      get state() { return state.state; },
      get port() { return state.is('connected') ? state.data.port : null; },
      get outboxSize() { return outbox.length; }
    };
  }

  globalThis.ytmJamBridge = createBridge;
})();
