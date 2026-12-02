// Explicit state machines. Each machine names its states and, for every
// state, the events it accepts and the state each one leads to. An event a
// state does not list is refused: the state stays, and the refusal goes to
// the test hook (the simulator counts any refusal as a broken invariant), so
// a transition nobody designed cannot happen silently.
//
// The data that only means something in one state travels with the state
// (`go(event, data)` replaces it), so no flag outlives the state it belongs to.
//
// Loaded as a plain script before content.js (isolated world), and imported
// for its side effect by background.js and the relay; each takes the factory
// from the global it leaves. page.js (main world) gets machine-main.js, an
// exact copy: Chrome injects a file once per frame, so the same file listed
// for both worlds would reach only the first (test/props/machines.test.mjs
// keeps the copy exact).
(() => {
  const HOOK = Symbol.for('ytm-jam:machine-hook');
  const report = event => {
    try { globalThis[HOOK]?.(event); } catch {}
  };

  function machine(name, initial, table, data = {}) {
    if (!(initial in table)) throw new Error(`${name}: no state ${initial}`);
    for (const [from, events] of Object.entries(table)) {
      for (const [event, to] of Object.entries(events)) {
        if (!(to in table)) throw new Error(`${name}: ${from} --${event}--> ${to}, no such state`);
      }
    }
    report({ kind: 'define', name, initial, table });
    let state = initial;
    let current = data;
    return {
      name,
      table,
      get state() { return state; },
      get data() { return current; },
      is: (...states) => states.includes(state),
      accepts: event => Object.hasOwn(table[state], event),
      // Take the transition `event` leads to from the current state.
      go(event, next = {}) {
        if (!Object.hasOwn(table[state], event)) {
          report({ kind: 'refused', name, from: state, event });
          return false;
        }
        const from = state;
        state = table[from][event];
        current = next;
        report({ kind: 'move', name, from, event, to: state });
        return true;
      }
    };
  }

  globalThis.ytmJamMachine = machine;
})();
