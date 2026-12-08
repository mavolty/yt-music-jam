// Jam session: owns the shared state, the relay socket and the server clock.
//
// Shared state merges without a leader, so both peers can act instantly:
//   play  – last-writer-wins register ordered by (v, by). Its `trail` holds
//           the songs played before this one, newest last, so the Jam
//           history always wins or loses together with Now playing.
//   items – queue entries keyed by id, ordered by (order, id). Besides its
//           fixed song, each holds two registers: `order`, last-writer-wins by
//           (ov, ow) like play, so concurrent drags settle on one answer; and
//           its title, artist and art, which only grow (the larger triple
//           wins), so a song added without a title takes the first one found.
//   gone  – ids removed from the queue (played or deleted)
// Every change broadcasts the whole state and receivers merge it, so
// duplicated, reordered or replayed frames are harmless. The page only ever
// receives a target to converge to; it never echoes what it is told.

import './machine.js';
const machine = globalThis.ytmJamMachine;
import { RELAY } from './config.js';
import { cleanTitle, mainArtist, parseLrc, chooseLyrics } from './lyrics.js';
import { checkForUpdate } from './updater.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SONG_LEAD = 700;
const RECONNECT_MS = [250, 500, 1000, 2000, 4000];
const PING_EVERY = 5000;
// No frame from the relay for this long means the socket is half-open: a
// dropped Wi-Fi path or NAT entry loses frames silently, and the OS can take
// from 20 s to 15 min to notice. Pongs arrive every PING_EVERY.
const SILENT_MAX = 15000;
const TRAIL_KEEP = 20;
const RESTART_AFTER = 3; // seconds into a song after which Previous restarts it
const END_STOP_AFTER = 4000; // ms to wait for YTM's autoplay after a song ends
const CHAT_KEEP = 200;
const CHAT_MAX_LEN = 500;
const CHAT_CHUNK_BYTES = 28000;
const STATE_CHUNK_BYTES = 40000; // plain JSON per frame; sealing grows it by 4/3, under the relay's 64 KB
const CHAT_AGE_MAX = 13 * 60 * 60 * 1000; // a Jam lasts at most 12 h
const LYRICS_CACHE_MAX = 30;
const LYRICS_SHIFT_MAX = 30;
const LYRICS_TITLE_WAIT = 3000;
const LRCLIB_TIMEOUT = 6000;
const YTM_LYRICS_TIMEOUT = 15000;
const LRCLIB_CLIENT = 'YT Music Jam (https://github.com/mavolty/yt-music-jam)';

// Signs writes to the LWW registers. lamport only grows within one session
// of one worker, and each of those gets a fresh writer, so (v, writer) never
// names two different writes, even when a rejoin or a restarted worker counts
// from a lower lamport again. (peer stays the person's identity for names,
// chat and the queue.)
let writer = crypto.randomUUID();
let state = emptyState();
let chat = new Map(); // id -> { id, by, name, text, at }
let lastChatAt = 0; // the stamp of this person's last message
const lyricsCache = new Map(); // videoId -> LyricsResult
const ytmWaiters = new Map(); // videoId -> Set<resolve>
let lamport = 0;
let ws = null;
let wsGeneration = 0;
let lastHeard = 0; // Date.now() of the last frame from the relay
let peers = [];
let clock = { offset: 0, rtt: Infinity, samples: [] };
let pingTimer = null;
let port = null;
// Songs queued without a title (added from a surface whose row could not be
// read, or by an older version): this person's page asks YTM, once per item
// (the same song can be queued again, untitled, after the first was named).
const metaAsked = new Set();

// ---------- the worker's machines ----------

// The Jam session and its relay socket. begin: the popup's start or join, or
// the stored Jam coming back at boot - it always tears down whatever Jam is
// live first, so it only ever leaves `idle`; ready/open/close: the socket;
// retry: the reconnect timer; silent: the heartbeat noticing a half-open
// socket; died: the relay ending the room; leave: the person going - the
// popup's Leave and Done both land here, and so does starting another Jam
// while this one is live. `ended` keeps only what the popup still shows; the
// session itself is gone, so nothing can write, seal or persist a dead Jam.
const CONN = {
  idle: { begin: 'joining' },
  joining: { ready: 'connecting', leave: 'idle' },
  connecting: { open: 'live', close: 'backoff', leave: 'idle' },
  live: { silent: 'connecting', close: 'backoff', died: 'ended', leave: 'idle' },
  backoff: { retry: 'connecting', leave: 'idle' },
  ended: { leave: 'idle' }
};
const conn = machine('conn', 'idle', CONN);

// The session only exists while the socket side of the machine does.
const mySession = () => (conn.is('connecting', 'live', 'backoff') ? conn.data.session : null);

// The end of a song on the Host's player. ask: nothing queued, nobody has
// been stepped yet - YTM is asked for its next and the worker waits
// END_STOP_AFTER for the answer to become a new write. report: the page
// repeating itself for the same write (a tab reloaded mid-wait): YTM was
// already asked, asking again could skip a song. due: the wait is over and
// nothing came - the Jam stops at the song's start (the stop is a write like
// any other, so it arrives here as played). played: a new write - the next
// song was adopted, or someone acted, and any of it is moot. reset: the Jam
// is gone.
const END_OF_SONG = {
  idle: { ask: 'waiting', reset: 'idle' },
  waiting: { report: 'waiting', due: 'idle', played: 'idle', reset: 'idle' }
};
const endOfSong = machine('end-of-song', 'idle', END_OF_SONG);
const writeKey = play => (play ? `${play.v}|${play.by}` : null);

// One song's lyrics. find: the tab may still be learning the title (3 s);
// title: ask the tab what YTM knows; ytm/miss: its answer, or none - either
// way LRCLIB is searched next; done: the answer, kept in the machine even
// when it was too poor to cache, so a shift change re-pushes it instead of
// dropping back to loading. find/recall/clear are legal in every state:
// another write, a cached answer and the end of the Jam each redirect the
// fetch from wherever it was.
const LYRICS = {
  idle: { find: 'finding', recall: 'ready', clear: 'idle' },
  finding: { title: 'asking', find: 'finding', recall: 'ready', clear: 'idle' },
  asking: { ytm: 'searching', miss: 'searching', find: 'finding', recall: 'ready', clear: 'idle' },
  searching: { done: 'ready', find: 'finding', recall: 'ready', clear: 'idle' },
  ready: { find: 'finding', recall: 'ready', clear: 'idle' }
};
const lyrics = machine('lyrics', 'idle', LYRICS);
let lyricsEpoch = 0; // stale fetch completions check it and drop their answer

// The self-update check. Every entry point (the alarm, the popup, an
// install) lands on check; one already running wins and the rest join its
// answer without a transition of their own, so one GitHub sequence serves a
// whole burst of callers.
const UPDATE_CHECK = {
  idle: { check: 'checking' },
  checking: { settle: 'idle' }
};
const updateCheck = machine('update-check', 'idle', UPDATE_CHECK);
let updateJob = null; // the promise every caller of the current burst joins

function emptyState() {
  return { play: null, items: {}, gone: {}, names: {}, nameAt: {}, lyricsShift: null };
}

const serverNow = () => Date.now() + clock.offset;
const lead = () => Math.round(Math.min(400, Math.max(120, (Number.isFinite(clock.rtt) ? clock.rtt : 150) + 60)));

// ---------- crypto ----------

const enc = new TextEncoder();
const dec = new TextDecoder();

async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

async function deriveRoom(code) {
  const id = [...(await digest(`ytm-jam:room:${code}`))].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
  const key = await crypto.subtle.importKey('raw', await digest(`ytm-jam:key:${code}`), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { roomId: id, key };
}

async function seal(session, message) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, session.key, enc.encode(JSON.stringify(message))));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  let bin = '';
  for (const b of out) bin += String.fromCharCode(b);
  return JSON.stringify({ e: btoa(bin) });
}

async function open(text) {
  const session = mySession();
  const bytes = Uint8Array.from(atob(JSON.parse(text).e), c => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, session.key, bytes.slice(12));
  return JSON.parse(dec.decode(plain));
}

// ---------- state ----------

const newer = (a, b) => !b || a.v > b.v || (a.v === b.v && a.by > b.by);
const clampShift = value => Math.round(Math.max(-LYRICS_SHIFT_MAX, Math.min(LYRICS_SHIFT_MAX, value)) * 100) / 100;

function validShift(s) {
  return Boolean(
    s && typeof s === 'object'
    && typeof s.videoId === 'string' && s.videoId.length > 0
    && typeof s.value === 'number' && Number.isFinite(s.value)
    && typeof s.v === 'number' && Number.isFinite(s.v)
    && typeof s.by === 'string' && s.by.length > 0
  );
}

function merge(incoming) {
  const beforePlay = state.play;
  const beforeShift = state.lyricsShift;
  if (incoming.play && newer(incoming.play, state.play)) state.play = incoming.play;
  if (incoming.lyricsShift && validShift(incoming.lyricsShift) && newer(incoming.lyricsShift, state.lyricsShift)) {
    state.lyricsShift = { ...incoming.lyricsShift, value: clampShift(incoming.lyricsShift.value) };
  }
  for (const [id, item] of Object.entries(incoming.items || {})) {
    if (validItem(id, item)) state.items[id] = mergeItem(Object.hasOwn(state.items, id) ? state.items[id] : null, item);
  }
  Object.assign(state.gone, incoming.gone);
  mergeNames(incoming);
  for (const id of Object.keys(state.gone)) delete state.items[id];
  lamport = Math.max(lamport, state.play?.v || 0, state.lyricsShift?.v || 0);
  for (const item of Object.values(state.items)) lamport = Math.max(lamport, orderStamp(item).v);
  return { playChanged: state.play !== beforePlay, shiftChanged: state.lyricsShift !== beforeShift };
}

const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const orderStamp = item => ({ v: Number(item.ov) || 0, by: typeof item.ow === 'string' ? item.ow : '' });
const metaOf = item => [item.title || '', item.artist || '', item.art || ''];
const metaAbove = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

// An item from a peer must name itself by its key and carry a real place and
// version; anything else is ignored the same way by every peer, so a broken
// or hostile peer cannot split the Jam (one peer keeping a bad value another
// rejects), freeze the version counter with a huge stamp, or reach a
// prototype through a key like "__proto__".
const VERSION_MAX = 2 ** 40;
const text = value => value === undefined || typeof value === 'string';
function validItem(id, item) {
  return Boolean(
    item && typeof item === 'object' && item.id === id && id !== '__proto__'
    && typeof item.videoId === 'string' && item.videoId && Number.isFinite(item.order)
    && (item.ov === undefined || (Number.isSafeInteger(item.ov) && item.ov >= 0 && item.ov < VERSION_MAX))
    && text(item.ow) && text(item.title) && text(item.artist) && text(item.art)
  );
}

function mergeItem(have, incoming) {
  if (!have) return incoming;
  let out = have;
  if (newer(orderStamp(incoming), orderStamp(have))) {
    out = { ...out, order: incoming.order, ov: incoming.ov, ow: incoming.ow };
  }
  if (metaAbove(metaOf(incoming), metaOf(out))) {
    const [title, artist, art] = metaOf(incoming);
    out = { ...out, title, artist, art };
  }
  return out;
}

const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

// A name is a register per person, written only by that person and stamped
// with their own clock when they join, so a rejoin under a new name wins
// everywhere whatever order frames arrive in. Equal stamps (peers from before
// stamps) fall back to the larger string, which is still order-independent.
function mergeNames(incoming) {
  for (const [peer, name] of Object.entries(incoming.names || {})) {
    if (typeof name !== 'string') continue;
    const at = Number(incoming.nameAt?.[peer]) || 0;
    const have = state.names[peer];
    const haveAt = state.nameAt[peer] || 0;
    if (have === undefined || at > haveAt || (at === haveAt && name > have)) {
      state.names[peer] = name;
      state.nameAt[peer] = at;
    }
  }
}

const queue = () => Object.values(state.items).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));

function setPlay(changes) {
  lamport += 1;
  const base = state.play || { videoId: null, playing: false, pos: 0, at: serverNow() };
  const next = { ...base, ...changes, v: lamport, by: writer };
  if (!changes.trail && base.videoId && next.videoId !== base.videoId) {
    const { videoId, title, artist } = base;
    next.trail = [...(base.trail || []), { videoId, title, artist }].slice(-TRAIL_KEEP);
  }
  state.play = next;
  commit(true);
}

function commit(playChanged) {
  if (playChanged) {
    pushTarget();
    syncLyrics();
    endOfSongPlayed();
  }
  pushQueue();
  persist();
  broadcast();
  notify();
}

// A new write (the next song was adopted, or someone acted): the wait is
// moot.
function endOfSongPlayed() {
  if (!endOfSong.is('waiting')) return;
  clearTimeout(endOfSong.data.timer);
  endOfSong.go('played');
}

function endOfSongReset() {
  if (endOfSong.is('waiting')) clearTimeout(endOfSong.data.timer);
  endOfSong.go('reset');
}

// The wait for YTM's autoplay is over: whatever was queued meanwhile plays
// now, and only a truly empty queue stops the Jam (the stop is a write like
// any other, so the machine hears it as played and is idle again).
function onEndWaitDue() {
  if (!endOfSong.is('waiting')) return; // a new write got there first
  if (popHead()) return; // its new write clears the wait
  const { key } = endOfSong.data;
  endOfSong.go('due'); // the wait is over: nothing came
  const last = state.play;
  if (last && last.playing && writeKey(last) === key) setPlay({ playing: false, pos: 0, at: serverNow() });
}

function positionNow(play) {
  if (!play) return 0;
  return play.playing ? play.pos + Math.max(0, serverNow() - play.at) / 1000 : play.pos;
}

function playNow(song, extra = {}) {
  setPlay({
    videoId: song.videoId, title: song.title || '', artist: song.artist || '', art: song.art || '',
    playing: true, pos: 0, at: serverNow() + SONG_LEAD, ...extra
  });
}

function place(item, order) {
  lamport += 1;
  state.items[item.id] = { ...state.items[item.id], order, ov: lamport, ow: writer };
}

function popHead() {
  const head = queue()[0];
  if (!head) return false;
  state.gone[head.id] = true;
  delete state.items[head.id];
  playNow(head, { from: head.byName });
  return true;
}

// Previous: restart the song, or within its first seconds go back to the
// song the Jam played before it. Popping the trail means pressing Previous
// again walks further back.
function stepBack(play) {
  const trail = play.trail || [];
  if (positionNow(play) > RESTART_AFTER || !trail.length) {
    return setPlay({ pos: 0, at: serverNow() + (play.playing ? lead() : 0) });
  }
  playNow(trail.at(-1), { trail: trail.slice(0, -1), from: undefined });
}

// A song's end or YTM's autoplay, reported against the write the page was
// following, is moot once the Jam has moved on: a worker that wakes to the
// end, the page's retry of it and the autoplay report must step the Jam once.
const stale = (intent, play) => Boolean(intent.of && (intent.of.v !== play?.v || intent.of.by !== play?.by));

function handleIntent(intent) {
  const session = mySession();
  if (!session || conn.is('ended')) return;
  const play = state.play;
  switch (intent.kind) {
    // Positions come from the page and media keys; a non-number would turn
    // into NaN, then null in JSON, and break every player's sync loop.
    case 'play':
      if (play) setPlay({ playing: true, pos: finite(intent.pos) ?? positionNow(play), at: serverNow() + lead() });
      break;
    case 'pause':
      if (play) setPlay({ playing: false, pos: finite(intent.pos) ?? positionNow(play), at: serverNow() });
      break;
    case 'seek':
      if (play && finite(intent.pos) !== undefined) setPlay({ pos: Math.max(0, intent.pos), at: serverNow() + (play.playing ? lead() : 0) });
      break;
    case 'song':
      // A song the user picked natively, or (host only) YTM autoplay.
      if (play?.videoId === intent.song.videoId) break;
      if (intent.auto && stale(intent, play)) break;
      if (intent.auto && popHead()) break;
      if (intent.auto && session.role !== 'host') break;
      playNow(intent.song);
      break;
    case 'meta': {
      // The title of a song YTM knew only by id: Now playing, and queued
      // copies missing their title or artist. Only missing fields are filled.
      const song = intent.song || {};
      if (typeof song.videoId !== 'string' || !song.title || typeof song.title !== 'string') break;
      let filled = false;
      for (const item of Object.values(state.items)) {
        if (item.videoId !== song.videoId || (item.title && item.artist)) continue;
        const named = { ...item, title: item.title || clip(song.title, 300), artist: item.artist || clip(song.artist, 300) };
        if (!metaAbove(metaOf(named), metaOf(item))) continue;
        state.items[item.id] = mergeItem(item, named);
        filled = true;
      }
      if (play?.videoId === song.videoId && !play.title) setPlay(song);
      else if (filled) commit(false);
      break;
    }
    case 'ended': {
      if (session.role !== 'host' || stale(intent, play)) break;
      if (popHead()) break;
      const key = writeKey(play);
      // The page repeating itself for the same write (a tab reloaded
      // mid-wait, or this worker restarted and the page asked again): YTM
      // was already asked for the next song, and asking again could skip one.
      if (endOfSong.is('waiting') && endOfSong.data.key === key) {
        endOfSong.go('report', endOfSong.data);
        break;
      }
      // With autoplay off YTM has nothing next. Stop the Jam at the song's
      // start, as YTM does, instead of leaving it "playing" past the end,
      // where Play would read as Pause and every player sits unstarted.
      if (intent.again) {
        if (state.play && state.play.v === play.v && state.play.by === play.by && state.play.playing) {
          setPlay({ playing: false, pos: 0, at: serverNow() });
        }
        break;
      }
      sendPage({ type: 'native', cmd: 'next', from: play?.videoId });
      endOfSong.go('ask', { key, timer: setTimeout(onEndWaitDue, END_STOP_AFTER) });
      break;
    }
    case 'next':
      if (popHead()) break;
      // `from`: the song the step is from, so a player YTM already moved
      // on does not step once more.
      if (session.role === 'host') sendPage({ type: 'native', cmd: 'next', from: play?.videoId });
      else send({ t: 'native', cmd: 'next', from: play?.videoId });
      break;
    case 'prev':
      if (play) stepBack(play);
      break;
    case 'enqueue': {
      const live = queue();
      const order = intent.next ? (live[0]?.order ?? 1) - 1 : (live.at(-1)?.order ?? 0) + 1;
      const id = crypto.randomUUID();
      const { videoId, title, artist, art } = intent.song || {};
      if (typeof videoId !== 'string' || !videoId) break;
      state.items[id] = { id, videoId: clip(videoId, 64), title: clip(title, 300), artist: clip(artist, 300), art: clip(art, 1000), order, by: session.peer, byName: session.name };
      commit(false);
      break;
    }
    case 'move': {
      // Drag and drop: put the item just before `before` (null: at the end).
      // It takes an order between its new neighbours; when none is left
      // between them (equal orders, or halved too often), the whole queue is
      // renumbered in its new sequence.
      const item = Object.hasOwn(state.items, intent.id) ? state.items[intent.id] : null;
      const live = queue();
      const rest = live.filter(other => other.id !== item?.id);
      const at = intent.before == null ? rest.length : rest.findIndex(other => other.id === intent.before);
      // Gone, or dropped on a song just removed: the panel showed the drop
      // already, so it is told the queue as it is.
      if (!item || at < 0 || live[at]?.id === item.id) {
        pushQueue();
        break;
      }
      const lo = rest[at - 1]?.order;
      const hi = rest[at]?.order;
      const order = lo === undefined ? (hi === undefined ? 0 : hi - 1) : hi === undefined ? lo + 1 : lo + (hi - lo) / 2;
      if ((lo === undefined || order > lo) && (hi === undefined || order < hi)) {
        place(item, order);
      } else {
        rest.splice(at, 0, item);
        rest.forEach((other, i) => place(other, i));
      }
      commit(false);
      break;
    }
    case 'remove':
      state.gone[intent.id] = true;
      delete state.items[intent.id];
      commit(false);
      break;
    case 'jump': {
      const item = state.items[intent.id];
      if (!item) break;
      state.gone[item.id] = true;
      delete state.items[item.id];
      playNow(item, { from: item.byName });
      break;
    }
    case 'seed':
      // First page report after starting a Jam: adopt whatever is playing.
      if (session.role === 'host' && !state.play && intent.song) setPlay({ ...intent.song, playing: intent.playing, pos: intent.pos, at: serverNow() });
      break;
  }
}

// ---------- chat ----------

const byTime = (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const chatList = () => [...chat.values()].sort(byTime);

function validChat(m) {
  return Boolean(
    m && typeof m === 'object'
    && typeof m.id === 'string' && m.id.length > 0 && m.id.length <= 64
    && typeof m.by === 'string' && m.by.length > 0 && m.by.length <= 64
    && typeof m.name === 'string' && m.name.length <= 100
    && typeof m.text === 'string' && m.text.trim().length > 0 && m.text.length <= CHAT_MAX_LEN
    // Within a Jam's lifetime: a far-future stamp would sort last forever
    // and push every real message out of the 200 kept.
    && typeof m.at === 'number' && Math.abs(m.at - serverNow()) < CHAT_AGE_MAX
  );
}

function mergeChat(incoming) {
  const added = [];
  for (const raw of incoming) {
    if (!validChat(raw) || chat.has(raw.id)) continue;
    const msg = { id: raw.id, by: raw.by, name: raw.name, text: raw.text, at: raw.at };
    chat.set(msg.id, msg);
    added.push(msg);
  }
  if (!added.length) return [];
  if (chat.size > CHAT_KEEP) {
    const all = chatList();
    for (const old of all.slice(0, all.length - CHAT_KEEP)) chat.delete(old.id);
  }
  return added.filter(m => chat.has(m.id));
}

function sendChat(text) {
  const session = mySession();
  if (!session || conn.is('ended') || typeof text !== 'string') return;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > CHAT_MAX_LEN) return;
  // The clock estimate can step back a little when a better sample comes in;
  // a person's own messages must still keep the order they were sent in.
  lastChatAt = Math.max(serverNow(), lastChatAt + 1);
  const msg = { id: crypto.randomUUID(), by: session.peer, name: session.name, text: trimmed, at: lastChatAt };
  mergeChat([msg]);
  send({ t: 'chat', msg });
  pushChat([msg]);
}

function sendChatHistory() {
  const all = chatList();
  if (!all.length) return;
  let batch = [];
  let size = 32;
  for (const msg of all) {
    const msgSize = enc.encode(JSON.stringify(msg)).length + 1;
    if (batch.length && size + msgSize > CHAT_CHUNK_BYTES) {
      send({ t: 'chat-sync', messages: batch });
      batch = [];
      size = 32;
    }
    batch.push(msg);
    size += msgSize;
  }
  if (batch.length) send({ t: 'chat-sync', messages: batch });
}

// ---------- relay ----------

async function send(message) {
  const session = mySession();
  const socket = ws;
  const gen = wsGeneration;
  if (!session || socket?.readyState !== WebSocket.OPEN) return;
  const frame = await seal(session, message);
  if (gen !== wsGeneration || ws !== socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(frame);
}

// The relay drops frames over 64 KB, and a long queue alone passes that
// (about 140 songs), which would stop all sync, play and pause included. The
// merge is per element, so the state goes out in pieces: the small registers
// first, then removals (so no removed song flashes back), then queue items.
function broadcast() {
  const { items, gone, ...core } = state;
  send({ t: 'state', state: core });
  sendChunked('gone', Object.entries(gone));
  sendChunked('items', Object.entries(items));
}

function sendChunked(field, entries) {
  let chunk = {};
  let size = 0;
  for (const [id, value] of entries) {
    const entrySize = enc.encode(JSON.stringify(id) + JSON.stringify(value)).length + 2;
    if (size && size + entrySize > STATE_CHUNK_BYTES) {
      send({ t: 'state', state: { [field]: chunk } });
      chunk = {};
      size = 0;
    }
    chunk[id] = value;
    size += entrySize;
  }
  if (size) send({ t: 'state', state: { [field]: chunk } });
}

// Enter `connecting` (from a session being built, a live socket the
// heartbeat gave up on, or the backoff timer): build the socket. The
// generation guards the socket's events against the state that made it.
function connect(session, attempt) {
  if (!conn.is('joining', 'live', 'backoff')) return;
  const gen = ++wsGeneration;
  ws?.close(); // a silent drop abandons its socket; leaving closed it already
  clearInterval(pingTimer);
  peers = [];
  conn.go(conn.is('joining') ? 'ready' : conn.is('live') ? 'silent' : 'retry', { session, attempt, gen });
  const relay = session.relay || RELAY;
  const socket = new WebSocket(`${relay.replace(/^http/, 'ws')}/rooms/${session.roomId}?role=${session.role}&peer=${session.peer}`);
  ws = socket;
  pushQueue();
  notify();

  socket.onopen = () => {
    if (gen !== wsGeneration || !conn.is('connecting')) return;
    lastHeard = Date.now();
    conn.go('open', { session: conn.data.session, gen, attempt: 0 }); // a live socket starts the backoff over
    clock.samples = [];
    burstPing();
    send({ t: 'hello' });
    broadcast();
    sendChatHistory();
    pushQueue();
    notify();
  };

  socket.onmessage = async event => {
    if (gen !== wsGeneration) return;
    lastHeard = Date.now();
    const text = event.data;
    if (text.startsWith('{"e"')) {
      let message;
      try { message = await open(text); } catch { return; }
      if (gen === wsGeneration) receive(message);
      return;
    }
    const message = JSON.parse(text);
    if (message.t === 'pong') return onPong(message);
    if (message.t === 'peers') {
      peers = message.peers;
      notify();
      pushQueue();
    }
    if (message.t === 'refused' || message.t === 'ended') end(message.reason || 'ended');
  };

  socket.onclose = () => {
    if (gen !== wsGeneration || !conn.is('connecting', 'live')) return;
    const { session, attempt } = conn.data;
    closeSocket();
    // The relay replaces a peer by id, so the next attempt is a fresh join.
    const nextAttempt = attempt + 1;
    const timer = setTimeout(() => {
      if (conn.is('backoff') && conn.data.timer === timer) connect(session, nextAttempt);
    }, RECONNECT_MS[Math.min(nextAttempt - 1, RECONNECT_MS.length - 1)]);
    conn.go('close', { session, attempt: nextAttempt, timer });
    pushQueue();
    notify();
  };
}

// Tear the socket side down: a new connection or none at all must never
// inherit a live heartbeat or a half-open socket.
function closeSocket() {
  wsGeneration++;
  ws?.close();
  ws = null;
  clearInterval(pingTimer);
  pingTimer = null;
  peers = [];
}

function receive(message) {
  if (message.t === 'hello') {
    broadcast();
    sendChatHistory();
    return;
  }
  if (message.t === 'state') {
    const { playChanged, shiftChanged } = merge(message.state);
    if (playChanged) {
      pushTarget();
      syncLyrics();
      endOfSongPlayed();
    } else if (shiftChanged) {
      pushLyrics();
    }
    pushQueue();
    persist();
    notify();
    return;
  }
  if (message.t === 'chat') {
    const added = mergeChat([message.msg]);
    if (added.length) pushChat(added);
    return;
  }
  if (message.t === 'chat-sync') {
    if (Array.isArray(message.messages)) {
      const added = mergeChat(message.messages);
      if (added.length) pushChat([]);
    }
    return;
  }
  if (message.t === 'native' && mySession()?.role === 'host') {
    if (message.cmd === 'next' && popHead()) return;
    sendPage({ type: 'native', cmd: message.cmd, from: typeof message.from === 'string' ? message.from : undefined });
  }
}

// ---------- clock ----------

function ping() {
  if (!conn.is('live') || ws?.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastHeard > SILENT_MAX) {
    connect(mySession(), conn.data.attempt + 1); // abandons the dead socket; the relay replaces it by peer id
    return;
  }
  ws.send(`{"t":"ping","c":${Date.now()}}`);
}

function burstPing() {
  clearInterval(pingTimer);
  let n = 0;
  pingTimer = setInterval(() => {
    ping();
    if (++n === 10) {
      clearInterval(pingTimer);
      pingTimer = setInterval(ping, PING_EVERY);
    }
  }, 120);
}

function onPong({ c, s }) {
  const now = Date.now();
  const rtt = now - c;
  clock.samples.push({ rtt, offset: s - (c + now) / 2 });
  clock.samples = clock.samples.slice(-12);
  const best = clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  const changed = Math.abs(best.offset - clock.offset) > 2;
  clock.offset = best.offset;
  clock.rtt = best.rtt;
  if (changed) pushTarget();
}

// ---------- lyrics ----------

function currentShift(videoId) {
  return state.lyricsShift && state.lyricsShift.videoId === videoId ? clampShift(state.lyricsShift.value) : 0;
}

function setLyricsShift(videoId, delta) {
  if (!mySession() || conn.is('ended') || !state.play?.videoId) return;
  if (videoId && videoId !== state.play.videoId) return;
  if (typeof delta !== 'number' || !Number.isFinite(delta)) return;
  const id = state.play.videoId;
  lamport += 1;
  state.lyricsShift = { videoId: id, value: clampShift(currentShift(id) + delta), v: lamport, by: writer };
  pushLyrics();
  persist();
  broadcast();
}

function cacheLyrics(videoId, result) {
  lyricsCache.delete(videoId);
  lyricsCache.set(videoId, result);
  while (lyricsCache.size > LYRICS_CACHE_MAX) {
    lyricsCache.delete(lyricsCache.keys().next().value);
  }
}

function pushLyrics() {
  if (!mySession() || conn.is('ended') || !state.play?.videoId) {
    sendPage({ type: 'lyrics', lyrics: null });
    return;
  }
  const videoId = state.play.videoId;
  const shift = currentShift(videoId);
  const cached = lyricsCache.get(videoId);
  const answer = cached || (lyrics.is('ready') && lyrics.data.videoId === videoId ? lyrics.data.result : null);
  if (answer) {
    sendPage({ type: 'lyrics', lyrics: { videoId, status: 'ready', ...answer, shift } });
  } else {
    sendPage({
      type: 'lyrics',
      lyrics: { videoId, status: 'loading', kind: 'none', lines: [], source: null, approximate: false, autoOffset: 0, shift }
    });
  }
}

// Every exit from `finding` clears its title timer.
function lyricsGo(event, data) {
  if (lyrics.is('finding') && lyrics.data.timer) clearTimeout(lyrics.data.timer);
  return lyrics.go(event, data);
}

function clearLyrics() {
  lyricsEpoch++;
  lyricsGo('clear');
}

function requestYtmLyrics(videoId) {
  if (!port) return Promise.resolve(null);
  return new Promise(resolve => {
    let set = ytmWaiters.get(videoId);
    if (!set) {
      set = new Set();
      ytmWaiters.set(videoId, set);
    }
    const done = value => {
      clearTimeout(timer);
      set.delete(done);
      if (!set.size) ytmWaiters.delete(videoId);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), YTM_LYRICS_TIMEOUT);
    set.add(done);
    sendPage({ type: 'lyrics-ytm', videoId });
  });
}

// The tab died mid-question: it can never answer, and waiting out the
// timeout would delay the LRCLIB search by 15 s for a reload that reconnects
// within a second.
function flushYtmWaiters() {
  for (const set of [...ytmWaiters.values()]) for (const done of [...set]) done(null);
}

function resolveYtmLyrics(message) {
  const set = ytmWaiters.get(message.videoId);
  if (!set) return;
  for (const done of [...set]) done(message);
}

async function fetchLrcUrl(url) {
  try {
    const res = await fetch(url, {
      headers: { 'Lrclib-Client': LRCLIB_CLIENT },
      signal: AbortSignal.timeout(LRCLIB_TIMEOUT)
    });
    if (res.status === 429) return { rateLimited: true, items: [] };
    if (!res.ok) return { rateLimited: false, items: [] };
    const data = await res.json();
    const items = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : [];
    return { rateLimited: false, items };
  } catch {
    return { rateLimited: false, items: [] };
  }
}

function hasExactLrc(records, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return false;
  return records.some(rec =>
    rec && !rec.instrumental && typeof rec.syncedLyrics === 'string'
    && Number.isFinite(rec.duration) && Math.abs(rec.duration - duration) <= 2
    && parseLrc(rec.syncedLyrics).some(l => l.text.length > 0)
  );
}

async function fetchLrclib(title, artist, duration) {
  const clean = cleanTitle(title);
  const main = mainArtist(artist);
  if (!clean) return { records: [], complete: true };
  const urls = [];
  if (main && Number.isFinite(duration) && duration > 0) {
    urls.push(`https://lrclib.net/api/get?track_name=${encodeURIComponent(clean)}&artist_name=${encodeURIComponent(main)}&duration=${Math.round(duration)}`);
  }
  if (main) {
    urls.push(`https://lrclib.net/api/search?track_name=${encodeURIComponent(clean)}&artist_name=${encodeURIComponent(main)}`);
    urls.push(`https://lrclib.net/api/search?q=${encodeURIComponent(`${clean} ${main}`)}`);
  }
  urls.push(`https://lrclib.net/api/search?q=${encodeURIComponent(clean)}`);

  const seen = new Set();
  const records = [];
  for (const url of urls) {
    const { rateLimited, items } = await fetchLrcUrl(url);
    for (const item of items) {
      const key = item?.id ?? JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      records.push(item);
    }
    if (rateLimited) return { records, complete: false };
    if (hasExactLrc(records, duration)) break;
  }
  return { records, complete: true };
}

// The 3 s the title gets: once it is up (or the wait is over - YTM's answer
// carries one too) the tab is asked what it knows.
function startLyricsFind(videoId) {
  lyricsEpoch++;
  const epoch = lyricsEpoch;
  const timer = setTimeout(() => {
    if (lyrics.is('finding') && lyrics.data.epoch === epoch) startLyricsAsk(videoId, epoch);
  }, LYRICS_TITLE_WAIT);
  lyricsGo('find', { videoId, timer, epoch });
  pushLyrics(); // the panel's "Finding lyrics..."
  if (state.play?.videoId === videoId && state.play.title) startLyricsAsk(videoId, epoch);
}

function startLyricsAsk(videoId, epoch) {
  if (!lyrics.is('finding') || lyrics.data.epoch !== epoch) return;
  if (!port) { clearLyrics(); return; }
  lyricsGo('title', { videoId, epoch });
  requestYtmLyrics(videoId).then(ytm => {
    if (!lyrics.is('asking') || lyrics.data.epoch !== epoch) return;
    lyrics.go(ytm ? 'ytm' : 'miss', { videoId, epoch, ytm });
    startLyricsSearch();
  });
}

async function startLyricsSearch() {
  if (!lyrics.is('searching')) return;
  const { videoId, epoch, ytm } = lyrics.data;
  const play = state.play?.videoId === videoId ? state.play : null;
  const title = play?.title || ytm?.title || '';
  const artist = play?.artist || ytm?.artist || '';
  const duration = Number.isFinite(ytm?.duration) && ytm.duration > 0 ? ytm.duration : null;
  const { records: lrclib, complete } = await fetchLrclib(title, artist, duration);
  const result = chooseLyrics({
    duration,
    isVideo: Boolean(ytm?.isVideo),
    lrclib,
    ytmTimed: ytm?.ytmTimed || null,
    ytmPlain: ytm?.ytmPlain || null
  });
  // Cache only answers; when every source failed (offline, no tab), show
  // the miss now and try again next time the song comes up. A rate-limited
  // LRCLIB answer may be missing the right record. Either way the machine
  // keeps the answer until the song changes, so shifts can re-push it.
  if (complete && (ytm || lrclib.length)) cacheLyrics(videoId, result);
  if (!lyrics.is('searching') || lyrics.data.epoch !== epoch) return; // the song moved on
  lyrics.go('done', { videoId, result });
  if (state.play?.videoId === videoId) pushLyrics();
}

function syncLyrics() {
  if (!mySession() || conn.is('ended') || !state.play?.videoId) {
    clearLyrics();
    sendPage({ type: 'lyrics', lyrics: null });
    return;
  }
  const videoId = state.play.videoId;
  // The song being fetched is already on its way; the title arriving just
  // starts the ask early.
  if (lyrics.data.videoId === videoId && lyrics.is('finding', 'asking', 'searching')) {
    if (lyrics.is('finding') && state.play.title) startLyricsAsk(videoId, lyrics.data.epoch);
    return;
  }
  const cached = lyricsCache.get(videoId);
  if (cached) {
    cacheLyrics(videoId, cached); // the LRU touches on use
    if (!(lyrics.is('ready') && lyrics.data.videoId === videoId)) lyricsGo('recall', { videoId, result: cached });
    pushLyrics();
    return;
  }
  if (lyrics.is('ready') && lyrics.data.videoId === videoId) {
    pushLyrics();
    return;
  }
  if (!port) return;
  // A different song, an uncacheable answer from last time, or nothing:
  // start over from the beginning.
  startLyricsFind(videoId);
}

// ---------- page ----------

function sendPage(message) {
  try { port?.postMessage(message); } catch { port = null; }
}

function pushTarget() {
  sendPage({ type: 'target', play: state.play, offset: clock.offset, role: mySession()?.role || null });
}

function pushQueue() {
  const session = mySession();
  // An ended Jam stays on the panel ("Jam ended") until the person is done.
  const shown = session || (conn.is('ended') ? conn.data : null);
  for (const item of queue()) {
    if ((item.title && item.artist) || metaAsked.has(item.id) || !port) continue;
    metaAsked.add(item.id);
    sendPage({ type: 'meta-request', videoId: item.videoId });
  }
  const partnerPeers = peers.filter(p => p.peer !== session?.peer).map(p => ({ peer: p.peer, name: state.names[p.peer] || 'Guest' }));
  sendPage({
    type: 'jam',
    jam: shown ? {
      code: shown.code, role: shown.role, status: snapshot().status,
      partners: partnerPeers.map(p => p.name), partnerPeers,
      queue: queue(), nowPlaying: state.play, me: shown.peer, myName: shown.name,
      names: { ...state.names }
    } : null
  });
}

// Every chat change passes through here, so it also keeps the stored copy
// that survives a service-worker restart. Stored apart from the Jam state so
// a seek does not rewrite 200 messages.
function pushChat(live = []) {
  const messages = chatList();
  sendPage({ type: 'chat', messages, live });
  if (mySession()) chrome.storage.session.set({ jamChat: messages });
}

chrome.runtime.onConnect.addListener(newPort => {
  if (newPort.name !== 'ytm-jam') return;
  if (port) {
    sendPage({ type: 'target', play: null, role: null });
    flushYtmWaiters(); // the replaced tab's answers are ignored once port moves on
  }
  port = newPort;
  metaAsked.clear(); // a new tab: its page has not been asked anything
  // A tab can reconnect before a restarted worker has restored the Jam, and
  // its first messages may be presses it held while the worker was down.
  // Handle every message after restore, in order.
  newPort.onMessage.addListener(message => restoring.then(() => {
    if (newPort !== port) return;
    if (message.type === 'intent') handleIntent(message.intent);
    if (message.type === 'chat') sendChat(message.text);
    if (message.type === 'lyrics-ytm-result') resolveYtmLyrics(message);
    if (message.type === 'lyrics-shift') setLyricsShift(message.videoId, message.delta);
    if (message.type === 'hello') {
      pushTarget();
      pushQueue();
      pushChat();
      pushLyrics();
      syncLyrics();
    }
  }));
  newPort.onDisconnect.addListener(() => {
    if (newPort !== port) return;
    port = null;
    flushYtmWaiters(); // the tab that could answer is gone
  });
});

// ---------- lifecycle ----------

function makeCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

let beginSeq = 0;

async function begin(code, role, name) {
  const req = ++beginSeq;
  leaveNow(); // another Jam live? announce its end to its room, close it
  conn.go('begin', { code, role, name, req });
  const { roomId, key } = await deriveRoom(code);
  if (!conn.is('joining') || conn.data.req !== req) return; // another begin won
  const stored = await chrome.storage.local.get(['peer', 'relay']); // relay: dev override
  if (!conn.is('joining') || conn.data.req !== req) return;
  const peer = stored.peer || crypto.randomUUID();
  await chrome.storage.local.set({ peer, name });
  if (!conn.is('joining') || conn.data.req !== req) return;
  state = emptyState();
  state.names[peer] = name;
  state.nameAt[peer] = Date.now();
  chat = new Map();
  lastChatAt = 0;
  lamport = 0;
  writer = crypto.randomUUID();
  connect({ code, role, name, peer, roomId, key, relay: stored.relay }, 0);
  sendPage({ type: 'seed' });
  pushTarget();
  pushQueue();
  pushChat();
  syncLyrics();
  persist();
}

// The relay ended or refused the room. What the popup still shows stays
// (code, role, name, why); nothing else does.
function end(reason) {
  if (!conn.is('live')) return;
  closeSocket();
  chat = new Map();
  lastChatAt = 0;
  clearLyrics();
  endOfSongReset();
  const { code, role, name, peer } = conn.data.session;
  conn.go('died', { code, role, name, peer, reason });
  sendPage({ type: 'target', play: null, role: null });
  pushQueue();
  pushChat();
  pushLyrics();
  notify();
  chrome.storage.session.remove(['jam', 'jamChat']);
}

// Leave the Jam - the popup's Leave, its Done, or another begin replacing
// it. The host announces the end to the room: its partners must not wait
// out the relay's 30 s grace for a host who is clearly not coming back.
function leaveNow() {
  const session = mySession();
  if (session && session.role === 'host' && ws?.readyState === WebSocket.OPEN) ws.send('{"t":"end"}');
  if (conn.is('connecting', 'live', 'backoff')) closeSocket();
  if (conn.is('backoff')) clearTimeout(conn.data.timer);
  if (!conn.is('idle')) conn.go('leave');
  state = emptyState();
  chat = new Map();
  lastChatAt = 0;
  clearLyrics();
  endOfSongReset();
  pushTarget();
  pushQueue();
  pushChat();
  pushLyrics();
  notify();
  chrome.storage.session.remove(['jam', 'jamChat']);
}

async function leave() {
  leaveNow();
  await chrome.storage.session.remove(['jam', 'jamChat']);
}

function persist() {
  const session = mySession();
  if (!session) return;
  const { key, ...rest } = session;
  chrome.storage.session.set({ jam: { session: rest, state, lamport } });
}

async function restore() {
  const { jam, jamChat } = await chrome.storage.session.get(['jam', 'jamChat']);
  if (!jam || !conn.is('idle')) return;
  const { key } = await deriveRoom(jam.session.code);
  if (!conn.is('idle')) return;
  const { code, role, name } = jam.session;
  conn.go('begin', { code, role, name, req: 0 }); // req 0: no popup begin can carry it
  state = { ...emptyState(), ...jam.state };
  chat = new Map();
  if (Array.isArray(jamChat)) mergeChat(jamChat);
  lastChatAt = 0;
  for (const m of chat.values()) if (m.by === jam.session.peer) lastChatAt = Math.max(lastChatAt, m.at);
  lamport = jam.lamport;
  connect({ ...jam.session, key }, 0);
  pushTarget();
  pushQueue();
  pushChat();
  syncLyrics();
}

// What the popup and the panel call the machine's state. A retry, waiting or
// already dialling, is reconnecting until the Jam is live again.
function statusOf() {
  if (conn.is('connecting')) return conn.data.attempt > 0 ? 'reconnecting' : 'connecting';
  return { idle: 'idle', joining: 'connecting', live: 'live', backoff: 'reconnecting', ended: 'ended' }[conn.state];
}

function snapshot() {
  const session = mySession();
  const shown = conn.is('joining', 'ended') ? conn.data : {};
  return {
    status: statusOf(),
    endedReason: conn.is('ended') ? conn.data.reason : '',
    code: session?.code || shown.code || null,
    role: session?.role || shown.role || null,
    name: session?.name || shown.name || null,
    partners: peers.filter(p => p.peer !== session?.peer).map(p => state.names[p.peer] || 'Guest'),
    nowPlaying: state.play, queueLength: queue().length, rtt: Number.isFinite(clock.rtt) ? clock.rtt : null,
    hasTab: Boolean(port)
  };
}

function notify() {
  chrome.runtime.sendMessage({ type: 'status', status: snapshot() }).catch(() => {});
}

// ---------- self-update ----------

const UPDATE_EVERY_MIN = 6 * 60;

const showBadge = update => Promise.all([
  chrome.action.setBadgeText({ text: update?.state === 'available' ? '↑' : '' }),
  chrome.action.setBadgeBackgroundColor({ color: '#c9b6ff' })
]);

// Stores { state: 'current' | 'available', count, checkedAt, error? } for the
// popup and shows an arrow on the toolbar icon when a version is waiting. A
// failed check keeps the last answer, so a known update does not disappear.
async function refreshUpdate() {
  if (updateCheck.is('checking')) return updateJob; // join the check in flight
  updateCheck.go('check');
  const job = (async () => {
    try {
      const { update: last } = await chrome.storage.local.get('update');
      let update;
      try {
        const { state, changed, checkedAt } = await checkForUpdate();
        update = { state, count: changed.length, checkedAt };
      } catch (error) {
        update = { ...(last || { state: 'current', count: 0 }), error: error.message, checkedAt: Date.now() };
      }
      await chrome.storage.local.set({ update });
      await showBadge(update);
      return update;
    } finally {
      updateJob = null;
      if (updateCheck.is('checking')) updateCheck.go('settle', { update: null });
    }
  })();
  if (updateCheck.is('checking')) updateJob = job;
  return job;
}

// Chrome forgets badge text when it restarts.
chrome.storage.local.get('update').then(({ update }) => showBadge(update));

// The service worker starts often; creating the alarm again would restart
// its clock each time, so create it only once.
chrome.alarms.get('update-check').then(alarm => alarm || chrome.alarms.create('update-check', { delayInMinutes: 1, periodInMinutes: UPDATE_EVERY_MIN }));
chrome.alarms.onAlarm.addListener(alarm => alarm.name === 'update-check' && refreshUpdate().catch(() => {}));

// After an update or reload the content scripts in open YouTube Music tabs
// are cut off from the new extension; reloading the tabs brings new ones in.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'update') return;
  for (const tab of await chrome.tabs.query({ url: 'https://music.youtube.com/*' })) chrome.tabs.reload(tab.id);
  refreshUpdate().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.type === 'check-update') {
    refreshUpdate().then(reply, error => reply({ error: error?.message || 'Update check failed' }));
    return true;
  }
  if (message.type === 'reload-after-update') {
    // Leave properly first: a Host that just vanished would strand Guests
    // for the relay's 30 s grace instead of ending the Jam at once.
    restoring.then(() => leave()).finally(() => chrome.runtime.reload());
    return false;
  }
  (async () => {
    // A popup message must meet the Jam that is coming back, not an idle
    // worker that is still reading it from storage.
    await restoring;
    if (message.type === 'start') await begin(makeCode(), 'host', message.name);
    if (message.type === 'join') await begin(message.code.toUpperCase().replace(/[^A-Z0-9]/g, ''), 'guest', message.name);
    if (message.type === 'leave') await leave();
    // Done on the ended view - or on a stale popup while the Jam is live:
    // either way the person is done with this Jam, so it is a leave.
    if (message.type === 'dismiss') await leave();
    reply(snapshot());
  })();
  return true;
});

const restoring = restore().catch(() => {}); // a broken stored Jam is no Jam
