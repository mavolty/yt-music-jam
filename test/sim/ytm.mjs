// A music.youtube.com tab: a fake YouTube Music player whose quirks are the
// ones seen live (see README in this folder), a fake DOM with both player
// bars, and the real extension/page.js loaded into it.
import vm from 'node:vm';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { EXT, loadScript, makeDate, timers, MACHINE_HOOK } from './core.mjs';

export const TO_PAGE = 'ytm-jam:to-page';
export const FROM_PAGE = 'ytm-jam:from-page';

// Selectors page.js matches, per player bar variant.
const BAR = {
  classic: {
    play: 'ytmusic-player-bar #play-pause-button',
    next: 'ytmusic-player-bar .next-button',
    prev: 'ytmusic-player-bar .previous-button',
    progress: 'ytmusic-player-bar #progress-bar'
  },
  miniplayer: {
    play: '.ytmusicPlayerControlsPlayPauseButton',
    next: '.ytmusicPlayerControlsNextButton',
    prev: '.ytmusicPlayerControlsPreviousButton',
    back: '.ytmusicPlayerControlsSeekBackwardButton',
    forward: '.ytmusicPlayerControlsSeekForwardButton',
    progress: 'input.ytMusicMiniPlayerProgressBar'
  }
};

export function catalog(rand, n = 12) {
  const songs = [];
  for (let i = 0; i < n; i++) {
    const videoId = `vid${String(i).padStart(8, '0')}`;
    songs.push({ videoId, title: `Song ${i}`, author: `Artist ${i % 5}`, duration: rand.int(40, 260) + rand.int(0, 999) / 1000 });
  }
  const byId = new Map(songs.map(s => [s.videoId, s]));
  return {
    songs,
    get: id => byId.get(id),
    // YouTube Music's own radio: a fixed successor per song.
    next: id => songs[(songs.findIndex(s => s.videoId === id) + 1) % songs.length].videoId
  };
}

// Options (all optional):
//   variant 'classic'|'miniplayer', autoplayOn, strictAutoplay (Chrome blocks
//   play until a click), cueChance (a load stays unstarted), stallRate (stalls
//   per second of playback), hidden (background tab: timers clamp to 1 s),
//   navDelay/loadDelay [min,max] ms, apiFail (chance YTM's own API call fails),
//   apiFailFirst (the first that many API calls for each song fail).
// tab.block(ms) keeps the page's main thread busy: neither the extension nor
// YouTube Music runs any timer until it is free, while the media plays on.
export function createTab(sim, rand, songs, opts, { skew = 0, onIntentEvent, log, machineHook }) {
  const o = {
    variant: 'classic', autoplayOn: true, strictAutoplay: false, cueChance: 0, stallRate: 0, apiFail: 0, apiFailFirst: 0,
    hidden: false, noVideo: false, navDelay: [40, 500], loadDelay: [80, 1500], seekDelay: [20, 250],
    ...opts
  };
  let videoMounted = !o.noVideo; // a freshly opened page may not have mounted <video> yet
  let mcTicks = 0; // MessageChannel spin ticks delivered on this tab
  const now = () => sim.now + skew;
  // Chrome clamps timers in hidden tabs to 1 s, except while the tab is
  // audible (playing, or played in the last few seconds).
  let lastAudible = -Infinity;
  const audible = () => { if (flowing()) lastAudible = now(); return now() - lastAudible < 3000; };
  let busyUntil = 0;
  const pageTimers = timers(sim, 'page', { minInterval: () => (o.hidden && !audible() ? 1000 : 0), busyUntil: () => busyUntil });
  const ytmTimers = timers(sim, 'ytm', { busyUntil: () => busyUntil }); // YouTube Music's own work and media time
  const delay = ([lo, hi]) => rand.int(lo, hi);
  const calls = []; // native player calls made by the extension: { at, call }
  let activated = false; // Chrome's sticky user activation
  let activatedAt = Infinity;
  const activate = () => { if (!activated) { activated = true; activatedAt = sim.now; } };

  // ---------------- player model ----------------
  const p = {
    dataId: null, // what getVideoData() reports
    state: -1,
    readyState: 0,
    paused: true,
    time: 0,
    anchor: now(),
    rate: 1,
    seekingUntil: 0,
    stallUntil: 0,
    duration: NaN, // the media element's; NaN until media loads
    navToken: 0,
    cursor: null, // the song YTM's own queue is on; its next is what Next and autoplay play
    endMark: 0, // set while YTM's autoplay is on its way after a natural end
    endTimer: 0,
    stallTimer: 0,
    history: []
  };
  const song = () => songs.get(p.dataId);
  const flowing = () => p.state === 1 && !p.paused && now() >= p.seekingUntil && now() >= p.stallUntil;
  function current() {
    if (!flowing()) return p.time;
    const t = p.time + ((now() - p.anchor) / 1000) * p.rate;
    return Number.isFinite(p.duration) ? Math.min(t, p.duration) : t;
  }
  function reanchor() {
    p.time = current();
    p.anchor = now();
  }
  function setState(state) {
    reanchor();
    p.state = state;
    if (state === 1 && Number.isFinite(p.duration)) armEnd();
  }
  function armEnd() {
    ytmTimers.clearTimeout(p.endTimer);
    if (!flowing() || !Number.isFinite(p.duration)) return;
    const ms = ((p.duration - current()) / p.rate) * 1000;
    p.endTimer = ytmTimers.setTimeout(() => {
      if (!flowing()) return;
      if (current() < p.duration - 1e-6) return armEnd();
      reached();
    }, Math.max(0, ms) + 1);
  }
  // The media reached its end by itself (the extension did not hold it).
  // Seen live: once it has, YTM's autoplay moves its queue on within 0.6 s,
  // even if the page pauses the ended song meanwhile, and a nextVideo() call
  // in that window moves it on once more (a song is skipped).
  function reached() {
    reanchor();
    p.time = p.duration;
    p.paused = true;
    p.state = 0;
    log?.('ytm ended natively', p.dataId);
    if (!o.autoplayOn) return;
    const mark = ++p.endMark;
    ytmTimers.setTimeout(() => {
      if (p.endMark !== mark) return;
      navigate(songs.next(p.cursor || p.dataId), 0, 'autonav');
    }, rand.int(0, 600));
  }
  const atMediaEnd = () => flowing() && Number.isFinite(p.duration) && current() >= p.duration - 1e-6;
  function maybeStall() {
    ytmTimers.clearTimeout(p.stallTimer);
    if (!o.stallRate) return;
    const wait = (-Math.log(1 - rand()) / o.stallRate) * 1000;
    p.stallTimer = ytmTimers.setTimeout(() => {
      if (!flowing()) return maybeStall();
      reanchor();
      p.stallUntil = now() + rand.int(200, 2500);
      ytmTimers.setTimeout(() => { reanchor(); armEnd(); maybeStall(); }, p.stallUntil - now() + 1);
    }, wait);
  }
  function startFlowing() {
    p.paused = false;
    setState(1);
    armEnd();
    maybeStall();
  }
  function loadMedia(token, then) {
    ytmTimers.setTimeout(() => {
      if (token !== p.navToken) return;
      reanchor();
      p.readyState = 4;
      p.duration = song().duration;
      then();
    }, delay(o.loadDelay));
  }
  // A navigation: YTM's own (autonav, user click) or the extension's yt-navigate.
  function navigate(videoId, start = 0, cause = 'nav') {
    if (!songs.get(videoId)) return;
    // A load from the person or the extension replaces YTM's pending
    // autoplay; its own steps (Next, autoplay) only move the queue on.
    if (cause !== 'next' && cause !== 'autonav') p.endMark++;
    p.cursor = videoId;
    const token = ++p.navToken;
    ytmTimers.clearTimeout(p.endTimer);
    ytmTimers.setTimeout(() => {
      if (token !== p.navToken) return;
      if (p.dataId) p.history.push(p.dataId);
      p.dataId = videoId;
      p.readyState = 0;
      p.duration = NaN;
      p.paused = true;
      p.time = 0;
      setState(-1);
      metadata();
      log?.(`ytm ${cause}`, videoId);
      const blocked = o.strictAutoplay && !activated;
      const cued = blocked || rand.chance(o.cueChance);
      if (cued) {
        p.time = Math.max(0, start);
        p.state = cued && blocked ? -1 : 5;
        return;
      }
      loadMedia(token, () => {
        p.time = Math.min(Math.max(0, start), p.duration);
        startFlowing();
      });
    }, delay(o.navDelay));
  }
  function metadata() {
    const s = song();
    nav.mediaSession.metadata = s ? { title: s.title, artist: s.author, artwork: [{ src: `https://img/${s.videoId}` }] } : null;
  }

  const api = {
    getPlayerState: () => p.state,
    getVideoData: () => (p.dataId ? { video_id: p.dataId, title: song().title, author: `${song().author} - Topic` } : { video_id: null }),
    getDuration: () => song()?.duration || 0,
    playVideo() {
      calls.push({ at: sim.now, call: 'playVideo' });
      if (!p.dataId) return;
      if (o.strictAutoplay && !activated) return; // NotAllowedError, swallowed by YTM
      if (p.state === 0) { p.time = 0; p.anchor = now(); p.endMark++; }
      if (p.readyState < 2) {
        const token = p.navToken;
        p.paused = false;
        setState(3);
        loadMedia(token, () => startFlowing());
        return;
      }
      if (!p.paused && p.state === 1) return;
      startFlowing();
    },
    pauseVideo() {
      calls.push({ at: sim.now, call: 'pauseVideo' });
      if (p.readyState < 2 && (p.state === -1 || p.state === 5)) return;
      if (atMediaEnd()) return reached(); // it ended before the pause landed
      reanchor();
      p.paused = true;
      ytmTimers.clearTimeout(p.endTimer);
      if (p.state !== 0) p.state = 2;
    },
    nextVideo() {
      calls.push({ at: sim.now, call: 'nextVideo' });
      if (o.autoplayOn) return navigate(songs.next(p.cursor || p.dataId), 0, 'next');
      // Nothing next. Seen live both ways: a reset to an unstarted 0:00, and
      // the "ended" state still there afterwards.
      if (p.state === 0 && (o.nothingNext === 'stay' || (o.nothingNext !== 'reset' && rand.chance(0.5)))) return;
      ++p.navToken;
      ytmTimers.clearTimeout(p.endTimer);
      p.readyState = 0;
      p.duration = NaN;
      p.paused = true;
      p.time = 0;
      p.state = -1;
    },
    previousVideo() {
      calls.push({ at: sim.now, call: 'previousVideo' });
      const back = p.history.at(-1);
      if (current() > 3 || !back) return seekTo(0);
      p.history.pop();
      navigate(back, 0, 'prev');
    },
    stopVideo() {
      ++p.navToken;
      ytmTimers.clearTimeout(p.endTimer);
      p.readyState = 0;
      p.duration = NaN;
      p.paused = true;
      p.state = 5;
    }
  };
  let jumpAfterSeek = false; // test hook: YTM moves the player right after the next seek
  function seekTo(t) {
    if (!Number.isFinite(t)) throw new TypeError("Failed to set the 'currentTime' property on 'HTMLMediaElement': The provided double value is non-finite.");
    if (jumpAfterSeek) {
      jumpAfterSeek = false;
      ytmTimers.setTimeout(() => { reanchor(); p.time = 0; armEnd(); }, 30);
    }
    reanchor();
    if (p.readyState < 2) { p.time = Math.max(0, t); return; }
    p.time = Math.min(Math.max(0, t), p.duration);
    if (p.time < p.duration) p.endMark++; // back into the song: autoplay is off its way
    p.seekingUntil = now() + delay(o.seekDelay);
    ytmTimers.setTimeout(() => { reanchor(); armEnd(); }, p.seekingUntil - now() + 1);
    if (p.time >= p.duration) reached();
    else if (p.state === 0) p.state = p.paused ? 2 : 1;
  }

  // ---------------- DOM ----------------
  const context = vm.createContext({});
  vm.runInContext(`
    class Element {
      constructor(tag, opts = {}) {
        this.tagName = tag.toUpperCase();
        this.id = opts.id || '';
        this.selectors = new Set(opts.selectors || []);
        this.isContentEditable = false;
        this.parent = opts.parent || null;
        Object.assign(this, opts.props || {});
      }
      matches(sel) { return sel.split(',').map(s => s.trim()).some(s => this.selectors.has(s)); }
      closest(sel) { for (let n = this; n; n = n.parent) if (n.matches(sel)) return n; return null; }
      querySelector() { return null; }
    }
    class HTMLElement extends Element {}
    class HTMLInputElement extends HTMLElement {}
    class Event {
      constructor(type, init = {}) { this.type = type; Object.assign(this, init); this.defaultPrevented = false; this.stopped = false; }
      preventDefault() { this.defaultPrevented = true; }
      stopImmediatePropagation() { this.stopped = true; }
      stopPropagation() { this.stopped = true; }
      composedPath() { return this.path || []; }
    }
    class CustomEvent extends Event {}
    globalThis.Element = Element; globalThis.HTMLElement = HTMLElement; globalThis.HTMLInputElement = HTMLInputElement;
    globalThis.Event = Event; globalThis.CustomEvent = CustomEvent;
  `, context);
  const C = name => vm.runInContext(name, context);
  const el = (cls, tag, opts) => new (C(cls))(tag, opts);

  const listeners = { window: new Map(), document: new Map() };
  const on = map => (type, fn) => { if (!map.has(type)) map.set(type, []); map.get(type).push(fn); };
  const off = map => (type, fn) => map.set(type, (map.get(type) || []).filter(f => f !== fn));
  function fire(map, event) {
    for (const fn of [...(map.get(event.type) || [])]) {
      try { fn(event); } catch (error) { sim.fail('page', error); }
      if (event.stopped) break;
    }
    return event;
  }

  const videoEl = el('HTMLElement', 'video');
  Object.defineProperties(videoEl, {
    currentTime: { get: current, set: seekTo },
    paused: { get: () => p.paused },
    readyState: { get: () => p.readyState },
    duration: { get: () => p.duration },
    ended: { get: () => Number.isFinite(p.duration) && (p.state === 0 || current() >= p.duration - 1e-6) },
    seeking: { get: () => now() < p.seekingUntil },
    playbackRate: {
      get: () => p.rate,
      set(rate) {
        if (!Number.isFinite(rate)) throw new TypeError('The provided double value is non-finite.');
        if (rate < 0.0625 || rate > 16) throw new Error('NotSupportedError: playbackRate out of range');
        reanchor();
        p.rate = rate;
        armEnd();
      }
    }
  });
  const playerEl = el('HTMLElement', 'div', { id: 'movie_player', props: { ...api, classList: { contains: () => false }, querySelector: s => (s === 'video' && videoMounted ? videoEl : null) } });

  const rows = new Map(); // videoId -> row node for queue menus
  const apiCalls = new Map(); // videoId -> API calls so far
  const dropdown = { positionTarget: null, close() {} };
  const appNavigator = {
    navigate(endpoint) {
      const watch = (endpoint?.toCommand?.() || endpoint)?.watchEndpoint;
      if (watch?.videoId) navigate(watch.videoId, watch.startTimeSeconds || 0, 'pick');
    }
  };
  const app = { inst: { navigator: appNavigator } };
  const body = {
    dispatchEvent(event) {
      if (event.type === 'yt-navigate') {
        const watch = event.detail?.endpoint?.watchEndpoint;
        calls.push({ at: sim.now, call: 'navigate', videoId: watch?.videoId, start: watch?.startTimeSeconds });
        if (watch?.videoId) navigate(watch.videoId, watch.startTimeSeconds || 0, 'yt-navigate');
      }
      return true;
    }
  };
  const document = {
    body,
    addEventListener: on(listeners.document),
    removeEventListener: off(listeners.document),
    dispatchEvent: event => { fire(listeners.document, event); return true; },
    querySelector(sel) {
      if (sel === '#movie_player') return playerEl;
      if (sel === 'video') return videoMounted ? videoEl : null;
      if (sel === 'ytmusic-app') return app;
      if (sel === 'ytmusic-popup-container tp-yt-iron-dropdown') return dropdown;
      return null;
    }
  };
  const handlers = {};
  const nav = {
    userActivation: { get hasBeenActive() { return activated; }, get isActive() { return activated; } },
    mediaSession: { metadata: null, setActionHandler(action, handler) { handlers[action] = handler; } }
  };

  Object.assign(context, {
    window: context, self: context, document, navigator: nav, console: { debug: (...a) => log?.(a.join(' ')), log() {}, warn() {}, error() {} },
    Date: makeDate(now),
    setTimeout: pageTimers.setTimeout, clearTimeout: pageTimers.clearTimeout,
    setInterval: pageTimers.setInterval, clearInterval: pageTimers.clearInterval,
    MessageChannel: class MessageChannel {
      constructor() {
        const a = { onmessage: null };
        const b = {
          postMessage: () => { if (!pageTimers.dead) sim.after(2, () => { if (!pageTimers.dead) { mcTicks++; a.onmessage?.({ data: 0 }); } }, 'page-mc'); }
        };
        this.port1 = a;
        this.port2 = b;
      }
    },
    addEventListener: on(listeners.window),
    removeEventListener: off(listeners.window),
    // YTM's own API, as the page calls it: only /next answers (a song's title
    // and artist, in the Up next panel shape); everything else fails.
    fetch: (url, init) => new Promise(resolve => {
      const fail = { ok: false, status: 503, json: async () => null };
      sim.after(rand.int(50, 600), () => {
        if (pageTimers.dead) return;
        let body = null;
        try { body = JSON.parse(init?.body || 'null'); } catch {}
        const s = String(url).startsWith('/youtubei/v1/next') && songs.get(body?.videoId);
        const calls = apiCalls.get(s?.videoId) || 0;
        apiCalls.set(s?.videoId, calls + 1);
        if (!s || calls < o.apiFailFirst || rand.chance(o.apiFail)) return resolve(fail);
        const panel = { videoId: s.videoId, title: { runs: [{ text: s.title }] }, shortBylineText: { runs: [{ text: s.author }] } };
        resolve({ ok: true, status: 200, json: async () => ({ contents: [{ playlistPanelVideoRenderer: panel }] }) });
      }, 'net');
    }),
    ytcfg: { get: key => (key === 'INNERTUBE_CONTEXT' ? { client: { clientName: 'WEB_REMIX' } } : undefined) },
    AbortSignal: { timeout: () => ({ aborted: false, addEventListener() {} }) },
    JSON, Math, Promise
  });

  context[MACHINE_HOOK] = machineHook;
  // Older checkouts (JAM_EXT) have no machine-main.js; the manifest loads it first.
  if (existsSync(join(EXT, 'machine-main.js'))) loadScript(join(EXT, 'machine-main.js'), context);
  loadScript(join(EXT, 'page.js'), context);
  // YTM (re)registers its media session handlers after load.
  for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekto', 'seekforward', 'seekbackward']) {
    nav.mediaSession.setActionHandler(action, details => {
      if (action === 'play') api.playVideo();
      else if (action === 'pause') api.pauseVideo();
      else if (action === 'nexttrack') api.nextVideo();
      else if (action === 'previoustrack') api.previousVideo();
      else if (action === 'seekto') seekTo(details.seekTime);
      else seekTo(current() + (action === 'seekforward' ? 10 : -10));
    });
  }

  // ---------------- user input ----------------
  function userEvent(type, path, extra = {}) {
    activate();
    const Ev = C('Event');
    const event = new Ev(type, { isTrusted: true, path, key: '', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...extra });
    fire(listeners.window, event);
    return event;
  }
  const bar = () => BAR[o.variant];
  const control = name => el('HTMLElement', 'button', { selectors: [bar()[name]] });
  const native = {
    play: () => (p.paused ? api.playVideo() : api.pauseVideo()),
    next: () => api.nextVideo(),
    prev: () => api.previousVideo(),
    back: () => seekTo(current() - 10),
    forward: () => seekTo(current() + 30)
  };
  const input = {
    click(name) {
      if (!bar()[name]) return false; // this bar has no such button
      const event = userEvent('click', [control(name)]);
      if (!event.stopped && !event.defaultPrevented) { native[name](); return 'native'; }
      return 'captured';
    },
    key(key, { shiftKey = false, origin = null } = {}) {
      const path = origin ? [origin] : [el('HTMLElement', 'body')];
      const event = userEvent('keydown', path, { key, shiftKey });
      if (event.stopped || event.defaultPrevented) return 'captured';
      if (origin && (/^(INPUT|TEXTAREA)$/.test(origin.tagName) || origin.id === 'ytm-jam-root')) return 'ignored';
      if (key === ' ' || key === ';') native.play();
      else if (key === 'j' || (shiftKey && key === 'N')) native.next();
      else if (key === 'k' || (shiftKey && key === 'P')) native.prev();
      else if (key === 'l') seekTo(current() + 10);
      else return 'ignored';
      return 'native';
    },
    progressNode() {
      const isMini = o.variant === 'miniplayer';
      return el(isMini ? 'HTMLInputElement' : 'HTMLElement', isMini ? 'input' : 'tp-yt-paper-slider', { selectors: [bar().progress] });
    },
    // Drag the progress bar to `seconds` (raw slider value may be '' or junk).
    scrub(value) {
      const node = input.scrubDown(value);
      input.scrubUp(node);
      input.scrubChange(node);
    },
    scrubDown(value) {
      const node = input.progressNode();
      userEvent('pointerdown', [node]);
      if (value !== undefined) {
        const s = Number(value);
        if (Number.isFinite(s)) seekTo(s); // YTM seeks live while dragging
        node.value = o.variant === 'miniplayer' ? String(value) : value;
      }
      return node;
    },
    scrubUp(node) { userEvent('pointerup', [node || input.progressNode()]); },
    scrubCancel(node) { userEvent('pointercancel', [node || input.progressNode()]); },
    scrubChange(node, value) {
      const n = node || input.progressNode();
      if (value !== undefined) n.value = o.variant === 'miniplayer' ? String(value) : value;
      userEvent('change', [n]);
    },
    // Click a song (search result, shelf, YTM's own Up next list).
    pick(videoId) {
      activate();
      app.inst.navigator.navigate({ watchEndpoint: { videoId } });
    },
    // "Add to queue" / "Play next" in a song's menu, opened from a surface:
    //   list    a search or playlist row, by its ⋮ button (the dropdown is
    //           anchored inside the row)
    //   context the same row, by a right-click: the dropdown is anchored to a
    //           floating point, not the row
    //   upnext  the player page's Up next list, by ⋮
    //   shelf   a Home shelf card, by a right-click
    //   unlinked a list row whose artist has no link ("Song • Someone"), by ⋮
    //   bare    a right-click on something that is no known row
    queueMenu(videoId, next = false, how = 'list') {
      const s = songs.get(videoId);
      const artistRun = { text: s.author, navigationEndpoint: { browseEndpoint: { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' } } } } };
      const shapes = {
        list: ['ytmusic-responsive-list-item-renderer', { playlistItemData: { videoId }, flexColumns: [
          { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: s.title }] } } },
          { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Song' }, { text: ' • ' }, artistRun] } } }
        ] }],
        upnext: ['ytmusic-player-queue-item', { videoId, title: { runs: [{ text: s.title }] }, shortBylineText: { runs: [{ text: s.author }] }, thumbnail: { thumbnails: [{ url: `https://img/${videoId}` }] } }],
        shelf: ['ytmusic-two-row-item-renderer', { title: { runs: [{ text: s.title }] }, subtitle: { runs: [{ text: 'Song' }, { text: ' • ' }, artistRun] }, navigationEndpoint: { watchEndpoint: { videoId } } }],
        unlinked: ['ytmusic-responsive-list-item-renderer', { playlistItemData: { videoId }, flexColumns: [
          { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: s.title }] } } },
          { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Song' }, { text: ' • ' }, { text: s.author }] } } }
        ] }],
        bare: ['div', null]
      };
      const [tag, data] = shapes[how === 'context' ? 'list' : how];
      const row = el('HTMLElement', tag, { selectors: data ? [tag] : [], props: data ? { data } : {} });
      const button = el('HTMLElement', 'button', { parent: row });
      rows.set(videoId, row);
      if (how === 'list' || how === 'upnext' || how === 'unlinked') {
        userEvent('click', [button, row]); // opens the menu; nothing the page captures
        dropdown.positionTarget = button;
      } else {
        userEvent('contextmenu', [row]);
        dropdown.positionTarget = el('HTMLElement', 'div', {});
      }
      const item = el('HTMLElement', 'ytmusic-menu-service-item-renderer', {
        props: { data: { serviceEndpoint: { queueAddEndpoint: { queueTarget: { videoId }, queueInsertPosition: next ? 'INSERT_AFTER_CURRENT_VIDEO' : 'INSERT_AT_END' } } } }
      });
      const event = userEvent('click', [item]);
      return event.stopped ? 'captured' : 'native';
    },
    mediaKey(action, details = {}) {
      activate();
      handlers[action]?.(details);
    },
    // A key typed inside the Jam panel (chat box, a tab button).
    // `on`: the chat box, or a focused button (Send, a tab, a queue row's ▶).
    panelKey(key, on = 'input') {
      const root = el('HTMLElement', 'div', { id: 'ytm-jam-root' });
      const target = on === 'button' ? el('HTMLElement', 'button', { parent: root }) : el('HTMLInputElement', 'input', { parent: root });
      return userEvent('keydown', [target, root], { key });
    },
    activate,
    // YTM moving the player to 0:00 just after the extension's next seek, so
    // the first reading after that seek is not where the seek landed.
    jumpAfterNextSeek() { jumpAfterSeek = true; },
    // YTM running into the end by itself (the extension's hold came late).
    reachEnd() { if (Number.isFinite(p.duration)) seekTo(p.duration); }
  };

  return {
    context, input, calls, opts: o, model: p, api,
    get activated() { return activated; },
    get activatedAt() { return activatedAt; },
    get mcTicks() { return mcTicks; },
    setVideoMounted(mounted) { videoMounted = Boolean(mounted); },
    current,
    setOpt(key, value) { o[key] = value; },
    block(ms) { busyUntil = Math.max(busyUntil, sim.now + ms); },
    // Open the page on a song (a reload lands unstarted, as seen live).
    open(videoId) {
      p.dataId = videoId;
      p.cursor = videoId;
      p.state = -1;
      p.readyState = 0;
      p.time = 0;
      metadata();
    },
    navigate,
    toPage: detail => document.dispatchEvent(new (C('CustomEvent'))(TO_PAGE, { detail })),
    onFromPage: fn => document.addEventListener(FROM_PAGE, fn),
    dispose() {
      pageTimers.dispose();
      ytmTimers.dispose();
    },
    get dead() { return pageTimers.dead; }
  };
}
