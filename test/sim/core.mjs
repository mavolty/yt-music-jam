// Deterministic virtual time for running the real extension and relay code.
// Every timer, socket frame and port message is an event on one queue; the
// clock jumps from event to event. Microtasks (promise chains) are drained
// after each event, so async code runs to its next await on virtual time.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

// Every explicit state machine (extension/machine.js) reports to this hook:
// its table when it is made, each transition, and each refused event.
export const MACHINE_HOOK = Symbol.for('ytm-jam:machine-hook');

export const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '../..');
// The extension and relay under test; point these at an old checkout to show
// a property fails on the code before its fix.
export const EXT = process.env.JAM_EXT || resolve(ROOT, 'extension');
export const RELAY_FILE = process.env.JAM_RELAY || resolve(ROOT, 'relay/worker.js');

export function rng(seed) {
  let a = seed >>> 0 || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  next.pick = list => list[Math.floor(next() * list.length)];
  next.chance = p => next() < p;
  return next;
}

const flush = () => new Promise(r => setImmediate(r));

export class Sim {
  constructor(seed = 1) {
    this.now = Date.UTC(2026, 10, 30, 12, 0, 0);
    this.queue = [];
    this.seq = 0;
    this.rand = rng(seed);
    this.errors = []; // { at, owner, error }
    this.cancelled = new Set();
  }

  // Binary heap ordered by (time, seq): equal times run in schedule order.
  schedule(time, fn, owner = 'sim') {
    const id = ++this.seq;
    const item = { time: Math.max(time, this.now), seq: id, fn, owner };
    const q = this.queue;
    q.push(item);
    let i = q.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(q[p], q[i])) break;
      [q[p], q[i]] = [q[i], q[p]];
      i = p;
    }
    return id;
  }

  after(ms, fn, owner) {
    return this.schedule(this.now + Math.max(0, Number(ms) || 0), fn, owner);
  }

  cancel(id) {
    this.cancelled.add(id);
  }

  pop() {
    const q = this.queue;
    const top = q[0];
    const last = q.pop();
    if (q.length) {
      q[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < q.length && less(q[l], q[m])) m = l;
        if (r < q.length && less(q[r], q[m])) m = r;
        if (m === i) break;
        [q[m], q[i]] = [q[i], q[m]];
        i = m;
      }
    }
    return top;
  }

  fail(owner, error) {
    this.errors.push({ at: this.now, owner, error });
  }

  // Runs events until `ms` of virtual time has passed.
  async run(ms) {
    const end = this.now + ms;
    await flush();
    while (this.queue.length && this.queue[0].time <= end) {
      const item = this.pop();
      if (this.cancelled.delete(item.seq)) continue;
      this.now = item.time;
      try {
        item.fn();
      } catch (error) {
        this.fail(item.owner, error);
      }
      await flush();
    }
    this.now = end;
    await flush();
  }

  // Runs until `predicate()` holds, checking after every event; gives up at `ms`.
  async until(predicate, ms = 30000) {
    const end = this.now + ms;
    await flush();
    if (predicate()) return true;
    while (this.queue.length && this.queue[0].time <= end) {
      const item = this.pop();
      if (this.cancelled.delete(item.seq)) continue;
      this.now = item.time;
      try {
        item.fn();
      } catch (error) {
        this.fail(item.owner, error);
      }
      await flush();
      if (predicate()) return true;
    }
    this.now = end;
    await flush();
    return predicate();
  }
}

const less = (a, b) => a.time < b.time || (a.time === b.time && a.seq < b.seq);

// Timers for one execution context (a page, a service worker). dispose()
// kills all of them at once, as when Chrome stops a worker or reloads a tab.
export function timers(sim, owner, { minInterval = () => 0, busyUntil = () => 0 } = {}) {
  const live = new Set();
  const moved = new Map(); // a timeout's id -> the id it runs under now
  let dead = false;
  // A busy main thread runs nothing until it is free; whatever fell due in
  // the meantime then runs in the order it fell due.
  const blocked = () => (busyUntil() > sim.now ? busyUntil() - sim.now : 0);
  const api = {
    setTimeout(fn, ms = 0, ...args) {
      if (dead || typeof fn !== 'function') return 0;
      let current = 0;
      const run = () => {
        if (dead) return;
        live.delete(current);
        const wait = blocked();
        if (wait) {
          current = sim.after(wait, run, owner);
          live.add(current);
          moved.set(id, current);
          return;
        }
        moved.delete(id);
        fn(...args);
      };
      const id = current = sim.after(Math.max(ms, minInterval(ms, false)), run, owner);
      live.add(id);
      return id;
    },
    clearTimeout(id) {
      const current = moved.get(id) ?? id;
      moved.delete(id);
      if (live.delete(current)) sim.cancel(current);
    },
    setInterval(fn, ms = 0, ...args) {
      if (dead || typeof fn !== 'function') return 0;
      const handle = { id: 0 };
      const fire = () => {
        if (dead) return;
        const wait = blocked();
        if (wait) {
          handle.id = sim.after(wait, fire, owner);
          return;
        }
        tick();
        fn(...args);
      };
      const tick = () => {
        handle.id = sim.after(Math.max(ms, 1, minInterval(ms, true)), fire, owner);
      };
      tick();
      const key = -(++sim.seq);
      intervals.set(key, handle);
      return key;
    },
    clearInterval(key) {
      const handle = intervals.get(key);
      if (!handle) return api.clearTimeout(key);
      sim.cancel(handle.id);
      intervals.delete(key);
    },
    dispose() {
      dead = true;
      for (const id of live) sim.cancel(id);
      for (const handle of intervals.values()) sim.cancel(handle.id);
      live.clear();
      intervals.clear();
    },
    get dead() {
      return dead;
    }
  };
  const intervals = new Map();
  return api;
}

export function makeDate(nowFn) {
  const Real = Date;
  function SimDate(...args) {
    if (!new.target) return new Real(nowFn()).toString();
    return args.length ? new Real(...args) : new Real(nowFn());
  }
  SimDate.now = () => Math.floor(nowFn());
  SimDate.UTC = Real.UTC;
  SimDate.parse = Real.parse;
  SimDate.prototype = Real.prototype;
  return SimDate;
}

// Web Crypto with real AES-GCM and SHA-256 (so frame sizes and tampering
// behave as in Chrome) but resolving without a trip through the thread pool,
// which virtual time could not wait for.
export function fakeCrypto(rand) {
  const bytes = n => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.floor(rand() * 256);
    return out;
  };
  const buf = data => Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  const ab = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return {
    getRandomValues(array) {
      array.set(bytes(array.length));
      return array;
    },
    randomUUID() {
      const h = Buffer.from(bytes(16)).toString('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    },
    subtle: {
      async digest(alg, data) {
        if (alg !== 'SHA-256' && alg?.name !== 'SHA-256' && alg !== 'SHA-1') throw new Error(`digest ${alg}`);
        return ab(createHash(alg === 'SHA-1' ? 'sha1' : 'sha256').update(buf(data)).digest());
      },
      async importKey(format, data) {
        return { raw: Buffer.from(buf(data)) };
      },
      async encrypt({ iv }, key, data) {
        const c = createCipheriv('aes-256-gcm', key.raw, buf(iv));
        const out = Buffer.concat([c.update(buf(data)), c.final(), c.getAuthTag()]);
        return ab(out);
      },
      async decrypt({ iv }, key, data) {
        const all = buf(data);
        const d = createDecipheriv('aes-256-gcm', key.raw, buf(iv));
        d.setAuthTag(all.subarray(all.length - 16));
        return ab(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]));
      }
    }
  };
}

// chrome.runtime messaging and chrome.storage serialize as JSON.
export const jsonClone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Loads an ES module graph into `context` (Node needs --experimental-vm-modules).
export async function loadModule(file, context) {
  const cache = new Map();
  const make = async path => {
    if (cache.has(path)) return cache.get(path);
    const mod = new vm.SourceTextModule(readFileSync(path, 'utf8'), { identifier: path, context });
    cache.set(path, mod);
    return mod;
  };
  const root = await make(file);
  await root.link(async (specifier, referencing) => make(resolve(dirname(referencing.identifier), specifier)));
  await root.evaluate();
  return root;
}

export function loadScript(file, context) {
  new vm.Script(readFileSync(file, 'utf8'), { filename: file }).runInContext(context);
}
