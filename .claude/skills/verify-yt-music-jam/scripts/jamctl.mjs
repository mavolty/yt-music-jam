#!/usr/bin/env node
// jamctl: drive two Chromium profiles (A = host, B = guest) with the YT Music
// Jam extension, a local relay and the real music.youtube.com.
//
// `up` starts a relay and a long-lived daemon that owns both browsers; every
// other command is a JSON call to that daemon, so a drive is a series of
// short commands against one live pair. `down` stops only what `up` started.
// Run `jamctl help` for the command list.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, openSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const EXTENSION = join(REPO, 'extension');
const STATE_DIR = join(tmpdir(), 'ytm-jam-verify');
const STATE = join(STATE_DIR, 'state.json');
const SONG = 'dQw4w9WgXcQ';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const SEARCH_SONGS = 'EgWKAQIIAWoQEAMQBBAJEAoQBRAREBAQFQ%3D%3D';

// YouTube Music serves two player bars (an A/B test as of 2026-11): the
// classic `ytmusic-player-bar` and the newer `ytmusic-miniplayer`.
const CONTROLS = {
  classic: {
    play: 'ytmusic-player-bar #play-pause-button',
    next: 'ytmusic-player-bar .next-button',
    prev: 'ytmusic-player-bar .previous-button',
    progress: 'ytmusic-player-bar #progress-bar'
  },
  miniplayer: {
    play: '.ytmusicPlayerControlsPlayPauseButton button',
    next: '.ytmusicPlayerControlsNextButton button',
    prev: '.ytmusicPlayerControlsPreviousButton button',
    progress: 'input.ytMusicMiniPlayerProgressBar'
  }
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const readState = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : null);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ---------------------------------------------------------------- client

async function call(cmd, args) {
  const state = readState();
  if (!state || !alive(state.daemonPid)) throw new Error('No live jamctl daemon. Run `jamctl up` first.');
  const res = await fetch(`http://127.0.0.1:${state.controlPort}/`, { method: 'POST', body: JSON.stringify({ cmd, args }) });
  const body = await res.json();
  if (!body.ok) throw new Error(body.error);
  return body.result;
}

async function relayOk(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return (await res.text()).includes('YT Music Jam relay');
  } catch { return false; }
}

async function up(flags) {
  const existing = readState();
  if (existing && alive(existing.daemonPid)) throw new Error(`A jamctl run is already live (run ${existing.runId}). Use it, or \`jamctl down\` first.`);
  const runId = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const scratch = join(STATE_DIR, runId);
  const evidence = join(REPO, 'artifacts', 'verify', runId);
  mkdirSync(scratch, { recursive: true });
  mkdirSync(evidence, { recursive: true });

  let relay = flags.relay;
  let relayPid = null;
  if (!relay) {
    const port = Number(flags['relay-port'] || 8797);
    relay = `http://127.0.0.1:${port}`;
    if (await relayOk(relay)) throw new Error(`Something already serves ${relay}. Stop it, or pass --relay-port <free port>.`);
    const log = openSync(join(evidence, 'relay.log'), 'a');
    const child = spawn(join(REPO, 'node_modules/.bin/wrangler'), ['dev', '--local', '--port', String(port), '--persist-to', join(scratch, 'wrangler')], {
      cwd: REPO, detached: true, stdio: ['ignore', log, log]
    });
    child.unref();
    relayPid = child.pid;
    for (let i = 0; i < 60 && !(await relayOk(relay)); i++) await sleep(500);
    if (!(await relayOk(relay))) throw new Error(`Relay did not come up; see ${join(evidence, 'relay.log')}`);
  }

  const controlPort = Number(flags['control-port'] || 8798);
  const log = openSync(join(evidence, 'daemon.log'), 'a');
  const daemon = spawn(process.execPath, [fileURLToPath(import.meta.url), 'daemon'], {
    cwd: REPO, detached: true, stdio: ['ignore', log, log],
    env: {
      ...process.env,
      // Lets context.route see the extension service worker's fetches (LRCLIB).
      PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS: '1',
      JAM_RUN: JSON.stringify({ runId, scratch, evidence, relay, controlPort, variant: flags.variant || '', lrclibSkew: Number(flags['lrclib-skew'] || 0) })
    }
  });
  daemon.unref();
  writeFileSync(STATE, JSON.stringify({ runId, scratch, evidence, relay, relayPid, daemonPid: daemon.pid, controlPort }, null, 2));
  for (let i = 0; i < 600; i++) {
    if (!alive(daemon.pid)) throw new Error(`Daemon exited during startup; see ${join(evidence, 'daemon.log')}`);
    try { if ((await call('ready')).ready) break; } catch {}
    await sleep(500);
  }
  return call('doctor');
}

function down() {
  const state = readState();
  if (!state) return { stopped: [], note: 'nothing to stop' };
  const stopped = [];
  for (const [name, pid] of [['daemon', state.daemonPid], ['relay', state.relayPid]]) {
    if (!pid || !alive(pid)) continue;
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
    stopped.push(`${name} ${pid}`);
  }
  rmSync(state.scratch, { recursive: true, force: true });
  rmSync(STATE, { force: true });
  return { stopped, evidenceKept: state.evidence };
}

// ---------------------------------------------------------------- daemon

async function daemon() {
  const run = JSON.parse(process.env.JAM_RUN);
  const { chromium } = await import('playwright');
  const wanted = Object.fromEntries((run.variant || '').split(',').filter(Boolean).map(kv => kv.split('=')));
  const profiles = {};
  let ready = false;
  const say = (...a) => console.log(new Date().toISOString(), ...a);

  async function launchProfile(label) {
    const dir = join(run.scratch, `profile-${label}`);
    const context = await chromium.launchPersistentContext(dir, {
      channel: 'chromium',
      headless: process.env.HEADED !== '1',
      userAgent: UA,
      locale: 'en-US',
      viewport: { width: 1280, height: 860 },
      args: [`--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
      // Chromium puts its SingletonSocket under TMPDIR; a long TMPDIR overflows
      // the 108-byte Unix socket path limit and the launch fails.
      env: { ...process.env, TMPDIR: tmpdir().length > 60 ? '/tmp' : tmpdir() }
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(relay => chrome.storage.local.set({ relay }), run.relay);
    if (wanted[label]) await context.addInitScript(forceVariant, wanted[label] === 'miniplayer');
    // Fault injection for the "Timing approximate" path: LRCLIB nearly always
    // has a recording of the right length, so shift every record's duration.
    if (run.lrclibSkew) {
      await context.route('https://lrclib.net/api/**', async route => {
        try {
          const response = await route.fetch();
          const body = await response.json().catch(() => null);
          if (!body) return await route.fulfill({ response });
          for (const rec of Array.isArray(body) ? body : [body]) if (Number.isFinite(rec?.duration)) rec.duration += run.lrclibSkew;
          await route.fulfill({ response, json: body });
        } catch {}
      });
    }
    // Logged-out profiles get ads; strip them so playback behaves like Premium.
    await context.route('**/youtubei/v1/player?*', async route => {
      try {
        const response = await route.fetch();
        const body = await response.json().catch(() => null);
        if (!body) return await route.fulfill({ response });
        for (const key of ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams']) delete body[key];
        await route.fulfill({ response, json: body });
      } catch {} // the profile closed mid-request
    });
    const page = context.pages()[0] || await context.newPage();
    page.on('console', msg => {
      if (msg.text().startsWith('[jam]')) appendFileSync(join(run.evidence, `console-${label}.log`), `${new Date().toISOString()} ${msg.text()}\n`);
    });
    page.on('pageerror', err => appendFileSync(join(run.evidence, `console-${label}.log`), `${new Date().toISOString()} pageerror ${err.message}\n`));
    await page.goto('https://music.youtube.com/');
    await page.waitForSelector('ytmusic-app');
    await navigate(page, { watchEndpoint: { videoId: SONG } });
    await page.waitForFunction(() => document.querySelector('#movie_player video')?.currentTime > 1, null, { timeout: 60000 });
    const profile = { label, context, worker, page, extensionId: new URL(worker.url()).host, popup: null };
    profile.variant = await variantOf(profile);
    await page.evaluate(() => document.querySelector('#movie_player')?.pauseVideo?.());
    say(`profile ${label}: ${profile.variant}${wanted[label] ? ` (forced ${wanted[label]})` : ''}`);
    return profile;
  }

  // YTM picks its player bar from the experiment flag
  // music_web_enable_wiz_miniplayer. Pin it before YTM reads its config.
  function forceVariant(on) {
    let cfg;
    const pin = target => {
      const flags = target?.data_?.EXPERIMENT_FLAGS;
      if (flags) flags.music_web_enable_wiz_miniplayer = on;
    };
    Object.defineProperty(window, 'ytcfg', {
      configurable: true,
      get: () => cfg,
      set(value) {
        cfg = value;
        const set = value?.set;
        if (typeof set === 'function' && !set.__jamPinned) {
          value.set = function (...args) { const out = set.apply(this, args); pin(value); return out; };
          value.set.__jamPinned = true;
        }
        pin(value);
      }
    });
  }

  const variantOf = p => p.page.evaluate(() => document.querySelector('ytmusic-miniplayer') ? 'miniplayer'
    : document.querySelector('ytmusic-player-bar #play-pause-button') ? 'classic' : 'none');

  const navigate = (page, endpoint) => page.evaluate(ep => document.body.dispatchEvent(new CustomEvent('yt-navigate', {
    bubbles: true, composed: true, detail: { endpoint: ep }
  })), endpoint);

  const probe = p => p.page.evaluate(() => {
    const player = document.querySelector('#movie_player');
    const v = player?.querySelector('video');
    const root = document.querySelector('#ytm-jam-root')?.shadowRoot;
    const text = sel => root?.querySelector(sel)?.textContent?.trim() || '';
    return {
      videoId: player?.getVideoData?.()?.video_id || null,
      t: v ? Number(v.currentTime.toFixed(3)) : null,
      paused: v ? v.paused : null,
      duration: v && Number.isFinite(v.duration) ? v.duration : null,
      rate: v?.playbackRate,
      playerState: player?.getPlayerState?.(),
      ad: Boolean(player?.classList.contains('ad-showing')),
      now: performance.timeOrigin + performance.now(),
      panel: root ? {
        visible: !root.querySelector('.wrap').hidden,
        label: text('.label'), sub: text('.sub'),
        now: text('.now .t'),
        queue: [...root.querySelectorAll('.queue li .t')].map(n => n.textContent)
      } : null,
      debug: window.__jamDebug || null
    };
  });

  async function popup(p) {
    if (!p.popup || p.popup.isClosed()) {
      p.popup = await p.context.newPage();
      await p.popup.goto(`chrome-extension://${p.extensionId}/popup.html`);
    }
    return p.popup;
  }

  // The popup only offers Start/Join from its idle view. Get there the way a
  // user would: "Done" on the ended view, "Leave"/"End Jam" on the live one.
  async function idlePopup(p) {
    const page = await popup(p);
    await page.reload();
    for (let i = 0; i < 3; i++) {
      if (await page.locator('[data-view="idle"]').isVisible()) return page;
      if (await page.locator('[data-view="ended"]').isVisible()) await page.click('#dismiss');
      else if (await page.locator('[data-view="live"]').isVisible()) await page.click('#leave');
      await sleep(500);
    }
    await page.locator('[data-view="idle"]').waitFor({ timeout: 5000 });
    return page;
  }

  async function popupStatus(p) {
    const page = await popup(p);
    return page.evaluate(() => chrome.runtime.sendMessage({ type: 'status' }));
  }

  async function searchRows(p, query) {
    await navigate(p.page, { searchEndpoint: { query, params: SEARCH_SONGS } });
    const rows = p.page.locator('ytmusic-shelf-renderer ytmusic-responsive-list-item-renderer');
    await rows.first().waitFor({ timeout: 15000 });
    await sleep(800);
    return rows;
  }

  async function control(p, name) {
    p.variant = await variantOf(p);
    const selector = CONTROLS[p.variant]?.[name];
    if (!selector) throw new Error(`No ${name} control for player bar variant "${p.variant}"`);
    // The miniplayer variant renders its controls twice (bar + hidden player-page header).
    await p.page.locator(selector).filter({ visible: true }).first().click({ timeout: 5000 });
    return { clicked: name, variant: p.variant, selector };
  }

  const commands = {
    ready: () => ({ ready }),
    async doctor() {
      const relayUp = await relayOk(run.relay);
      const out = { runId: run.runId, relay: run.relay, relayUp, evidence: run.evidence, profiles: {} };
      for (const p of Object.values(profiles)) {
        p.variant = await variantOf(p).catch(() => 'unreachable');
        out.profiles[p.label] = {
          variant: p.variant,
          extensionId: p.extensionId,
          url: p.page.url(),
          relayOverride: await p.worker.evaluate(() => chrome.storage.local.get('relay').then(s => s.relay)).catch(() => 'worker unreachable'),
          // content.js draws the panel host on load; without it the content
          // script died (a load error shows nowhere else).
          panelHost: await p.page.evaluate(() => Boolean(document.querySelector('#ytm-jam-root'))).catch(() => false),
          jam: await popupStatus(p).catch(e => `status error: ${e.message}`)
        };
      }
      out.healthy = relayUp && Object.values(out.profiles).every(p => p.variant !== 'unreachable' && p.relayOverride === run.relay && p.panelHost);
      return out;
    },
    probe: async ({ who }) => (who ? probe(profiles[who]) : Object.fromEntries(await Promise.all(Object.values(profiles).map(async p => [p.label, await probe(p)])))),
    async load({ who, videoId }) { await navigate(profiles[who].page, { watchEndpoint: { videoId: videoId || SONG } }); return { loading: videoId || SONG }; },
    async start({ name }) {
      const page = await idlePopup(profiles.A);
      await page.fill('#name', name || 'Ruth');
      await page.click('#start');
      await page.waitForSelector('#bigcode span');
      return { code: (await page.locator('#bigcode').innerText()).replace(/\s/g, ''), status: await popupStatus(profiles.A) };
    },
    async join({ who = 'B', name, code }) {
      const page = await idlePopup(profiles[who]);
      await page.fill('#name', name || 'Sari');
      await page.fill('#code', code);
      await page.click('#join button');
      await sleep(1500);
      return popupStatus(profiles[who]);
    },
    async leave({ who }) { const page = await popup(profiles[who]); await page.click('#leave'); await sleep(500); return popupStatus(profiles[who]); },
    status: ({ who }) => popupStatus(profiles[who]),
    click: ({ who, control: name }) => control(profiles[who], name),
    // Fault injection: the extension's service worker busy (as if waking or
    // stuck) for ms; messages to it wait. Returns at once.
    stallWorker({ who, ms = 3000 }) {
      profiles[who].worker.evaluate(n => { const end = Date.now() + n; while (Date.now() < end); }, Number(ms)).catch(() => {});
      return { stalled: who, ms: Number(ms) };
    },
    // The extension reloads under the open tabs (chrome://extensions Reload,
    // an update). The old worker handle is gone afterwards; `down` and `up`
    // start clean.
    async reloadExtension({ who }) {
      await profiles[who].worker.evaluate(() => chrome.runtime.reload()).catch(() => {});
      return { reloaded: who };
    },
    // Fault injection: the page's main thread busy for ms (a slow laptop), now
    // or once the song is within `before` seconds of its end. Media plays on.
    async blockPage({ who, ms = 1000, before }) {
      await profiles[who].page.evaluate(([n, b]) => {
        const block = () => { const end = Date.now() + n; while (Date.now() < end); };
        if (b === undefined) return void setTimeout(block, 0);
        const watch = setInterval(() => {
          const v = document.querySelector('video');
          if (v && v.duration - v.currentTime < b) { clearInterval(watch); block(); }
        }, 20);
      }, [Number(ms), before === undefined ? undefined : Number(before)]);
      return { blocking: who, ms: Number(ms), before: before === undefined ? 'now' : Number(before) };
    },
    // A real click on any element of the page, e.g. a row of YTM's own queue.
    async tap({ who, selector, nth = 0 }) {
      await profiles[who].page.locator(selector).nth(Number(nth)).click();
      return { tapped: selector, nth: Number(nth) };
    },
    async seek({ who, fraction }) {
      const p = profiles[who];
      p.variant = await variantOf(p);
      const box = await p.page.locator(CONTROLS[p.variant].progress).filter({ visible: true }).first().boundingBox();
      await p.page.mouse.click(box.x + box.width * Number(fraction), box.y + box.height / 2);
      return { variant: p.variant, fraction: Number(fraction) };
    },
    async key({ who, key }) { await profiles[who].page.locator('body').press(key); return { pressed: key }; },
    async queueAdd({ who, query, next }) {
      const p = profiles[who];
      const row = (await searchRows(p, query)).first();
      const videoId = await row.evaluate(el => el.data?.playlistItemData?.videoId);
      await row.hover();
      await row.locator('ytmusic-menu-renderer').last().locator('yt-button-shape button, button').last().click();
      const label = next ? 'Play next' : 'Add to queue';
      await p.page.locator('ytmusic-popup-container tp-yt-iron-dropdown ytmusic-menu-popup-renderer #items > *', { hasText: label }).first().click({ timeout: 5000 });
      return { queued: videoId, via: label };
    },
    // The same song menu on any surface of the current page: Home shelves,
    // album and playlist rows, the player page's Up next. right=true opens it
    // with a right-click on the row instead of its ⋮ button.
    async menuAdd({ who, selector, nth = 0, right, next }) {
      const p = profiles[who];
      const row = p.page.locator(selector).filter({ visible: true }).nth(Number(nth));
      await row.scrollIntoViewIfNeeded({ timeout: 5000 });
      await row.hover();
      if (right === 'true' || right === true) await row.click({ button: 'right' });
      else await row.locator('ytmusic-menu-renderer').last().locator('yt-button-shape button, button').last().click({ force: true });
      const label = next === 'true' || next === true ? 'Play next' : 'Add to queue';
      await p.page.locator('ytmusic-popup-container tp-yt-iron-dropdown ytmusic-menu-popup-renderer #items > *', { hasText: label }).first().click({ timeout: 5000 });
      return { via: label, row: (await row.innerText()).split('\n').slice(0, 2) };
    },
    async pick({ who, query, index = 0 }) {
      const p = profiles[who];
      const row = (await searchRows(p, query)).nth(Number(index));
      const videoId = await row.evaluate(el => el.data?.playlistItemData?.videoId);
      await row.locator('.title a, yt-formatted-string.title a').first().click();
      return { picked: videoId };
    },
    async panel({ who, open, tab }) {
      const p = profiles[who];
      if (open) {
        const card = p.page.locator('#ytm-jam-root .card');
        if (!(await card.isVisible())) await p.page.locator('#ytm-jam-root .pill').click({ timeout: 5000 });
      }
      if (tab) {
        const btn = p.page.locator(`#ytm-jam-root [role="tab"][data-tab="${String(tab).toLowerCase()}"]`);
        if ((await btn.getAttribute('aria-selected')) !== 'true') await btn.click({ timeout: 5000 });
      }
      return (await probe(p)).panel;
    },
    async chatSend({ who, text }) {
      const p = profiles[who];
      const msg = String(text ?? '');
      await commands.panel({ who, open: true, tab: 'chat' });
      const input = p.page.locator('#ytm-jam-root .chat-input');
      await input.click({ timeout: 5000 });
      await p.page.keyboard.type(msg);
      await p.page.keyboard.press('Enter');
      return { sent: msg };
    },
    async chatRead({ who }) {
      return profiles[who].page.evaluate(() => {
        const root = document.querySelector('#ytm-jam-root')?.shadowRoot;
        if (!root) return { unread: 0, tab: null, messages: [] };
        const badge = root.querySelector('.pill .badge');
        const unread = badge && !badge.hidden ? Number(badge.textContent.trim()) || 0 : 0;
        const selected = root.querySelector('[role="tab"][aria-selected="true"]');
        const tab = selected?.querySelector('.tab-label')?.textContent?.trim() || selected?.textContent?.trim() || null;
        let lastName = '';
        const messages = [...root.querySelectorAll('.chat-msg')].map(row => {
          const nameEl = row.querySelector('.chat-name');
          const name = nameEl ? nameEl.textContent : lastName;
          lastName = name;
          return {
            name,
            text: row.querySelector('.chat-text')?.textContent || '',
            time: row.querySelector('.chat-time')?.textContent || ''
          };
        });
        return { unread, tab, messages };
      });
    },
    async lyrics({ who }) {
      return profiles[who].page.evaluate(() => {
        const root = document.querySelector('#ytm-jam-root')?.shadowRoot;
        const panel = root?.querySelector('.panel-lyrics');
        if (!panel) {
          return { kind: null, source: null, label: '', approximate: false, shift: 0, lineCount: 0, activeIndex: -1, activeText: null };
        }
        const bar = panel.querySelector('.lyrics-bar');
        const label = (bar && !bar.hidden && panel.querySelector('.lyrics-label')?.textContent?.trim())
          || panel.querySelector('.lyrics-empty')?.textContent?.trim()
          || '';
        const lines = [...panel.querySelectorAll('.lyrics-line')];
        const activeIndex = lines.findIndex(n => n.classList.contains('active'));
        const activeText = activeIndex >= 0 ? lines[activeIndex].textContent : null;
        return {
          kind: panel.dataset.kind || null,
          source: panel.dataset.source || null,
          label,
          approximate: panel.dataset.approximate === 'true',
          shift: Number(panel.dataset.shift || 0),
          lineCount: lines.length,
          activeIndex,
          activeText
        };
      });
    },
    async lyricsShift({ who, delta }) {
      const p = profiles[who];
      const step = Number(delta);
      if (step !== 0.25 && step !== -0.25) throw new Error('delta must be 0.25 or -0.25');
      await commands.panel({ who, open: true, tab: 'lyrics' });
      const btn = p.page.locator(step > 0 ? '#ytm-jam-root .shift-plus' : '#ytm-jam-root .shift-minus');
      await btn.click({ timeout: 5000 });
      await sleep(100);
      return commands.lyrics({ who });
    },
    async queueAct({ who, index = 0, action }) {
      const p = profiles[who];
      await commands.panel({ who, open: true, tab: 'queue' });
      const row = p.page.locator('#ytm-jam-root .queue li').nth(Number(index));
      const title = await row.locator('.t').textContent();
      await row.locator('.acts button').nth(action === 'remove' ? 1 : 0).click({ timeout: 5000 });
      return { [action === 'remove' ? 'removed' : 'playing']: title };
    },
    // Drag queued row `from` with the mouse and drop it on row `to`'s upper
    // half, so it lands before that row; --to end drops it after the last row.
    // --keys true instead presses Alt+Up/Down until the row is at index `to`
    // (end: the last index).
    async queueDrag({ who, from, to, keys }) {
      const p = profiles[who];
      await commands.panel({ who, open: true, tab: 'queue' });
      const rows = p.page.locator('#ytm-jam-root .queue li');
      const titles = () => rows.locator('.t').allTextContents();
      const before = await titles();
      const src = rows.nth(Number(from));
      if (keys === true || keys === 'true') {
        const last = (await rows.count()) - 1;
        const steps = (to === 'end' ? last : Number(to)) - Number(from);
        // The row is redrawn after each move; the moved one keeps focus.
        for (let i = 0; i < Math.abs(steps); i++) {
          const row = i === 0 ? src : p.page.locator('#ytm-jam-root .queue li:focus');
          await row.press(steps < 0 ? 'Alt+ArrowUp' : 'Alt+ArrowDown');
          await sleep(300);
        }
      } else {
        await src.scrollIntoViewIfNeeded();
        const a = await src.locator('.t').boundingBox();
        const count = await rows.count();
        const dest = to === 'end' ? rows.nth(count - 1) : rows.nth(Number(to));
        const b = await dest.boundingBox();
        const y = to === 'end' ? b.y + b.height + 6 : b.y + b.height * 0.25;
        await p.page.mouse.move(a.x + 10, a.y + a.height / 2);
        await p.page.mouse.down();
        for (let i = 1; i <= 8; i++) await p.page.mouse.move(a.x + 10, a.y + a.height / 2 + (y - a.y - a.height / 2) * i / 8);
        await p.page.mouse.up();
      }
      await sleep(800);
      return { before, after: await titles() };
    },
    // A real key press on an element inside the Jam panel (focuses it first).
    async panelKey({ who, target, key }) {
      const selector = { input: '.chat-input', send: '.chat-send', 'tab-queue': '#tab-queue', 'tab-chat': '#tab-chat', 'tab-lyrics': '#tab-lyrics' }[target];
      if (!selector) throw new Error('target must be input, send, tab-queue, tab-chat or tab-lyrics');
      await commands.panel({ who, open: true });
      await profiles[who].page.locator(`#ytm-jam-root ${selector}`).press(key);
      return { pressed: key, on: target };
    },
    async shot({ who, name, popup: ofPopup }) {
      const p = profiles[who];
      const path = join(run.evidence, `${name || `${who}-${Date.now()}`}.png`);
      await (ofPopup ? await popup(p) : p.page).screenshot({ path });
      return { path };
    },
    async eval({ who, js }) { return profiles[who].page.evaluate(js); },
    // Cut or restore one profile's network (pages and the extension worker).
    async offline({ who, on }) { const off = on === true || on === 'true'; await profiles[who].context.setOffline(off); return { who, offline: off }; },
    async drift({ samples = 20, gap = 200 }) {
      const diffs = [];
      for (let i = 0; i < samples; i++) {
        const [x, y] = await Promise.all([probe(profiles.A), probe(profiles.B)]);
        if (!x.ad && !y.ad && x.videoId === y.videoId && !x.paused && !y.paused) diffs.push(Math.abs(x.t - (y.t + (x.now - y.now) / 1000 * y.rate)) * 1000);
        await sleep(gap);
      }
      diffs.sort((p, q) => p - q);
      return { n: diffs.length, medianMs: Math.round(diffs[diffs.length >> 1] ?? NaN), maxMs: Math.round(diffs.at(-1) ?? NaN) };
    }
  };

  createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { cmd, args = {} } = JSON.parse(body || '{}');
      if (!commands[cmd]) throw new Error(`Unknown command ${cmd}`);
      if (args.who && !profiles[args.who]) throw new Error(`Unknown profile ${args.who}; use A or B`);
      const result = await commands[cmd](args);
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      say('command failed', error.message);
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
  }).listen(run.controlPort, '127.0.0.1');

  const shutdown = async () => {
    await Promise.all(Object.values(profiles).map(p => p.context.close().catch(() => {})));
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  const [A, B] = await Promise.all([launchProfile('A'), launchProfile('B')]);
  Object.assign(profiles, { A, B });
  ready = true;
  say('ready', A.variant, B.variant);
}

// ---------------------------------------------------------------- CLI

const HELP = `jamctl <command> [--flag value ...]   (A = host profile, B = guest profile)

  up [--variant A=classic|miniplayer,B=...] [--lrclib-skew 20] [--relay URL] [--relay-port 8797] [--control-port 8798]
                                   start relay + both browsers on music.youtube.com, paused on ${SONG}
  doctor                           relay, browsers, player-bar variant, relay override, Jam status
  down                             stop what \`up\` started; evidence stays in artifacts/verify/<run>/
  probe [--who A|B]                video id, time, paused, rate, Jam panel text
  load --who A --video-id ID       navigate to a song the way the app does
  start [--name Ruth]              A starts a Jam from the popup; prints the code
  join --code CODE [--who B] [--name Sari]
  leave --who A|B                  popup Leave / End Jam button
  status --who A|B                 popup status snapshot
  click --who A|B --control play|next|prev    real click on the player bar (either variant)
  seek --who A|B --fraction 0.5    real click on the progress bar
  key --who A|B --key " "          keyboard shortcut on the page (" ", j, k, Shift+ArrowRight ...)
  queue-add --who A|B --query "a-ha take on me" [--next true]   search + song menu "Add to queue"/"Play next"
  menu-add --who A|B --selector CSS [--nth 0] [--right true] [--next true]   song menu on any row of the current page (⋮ or right-click)
  pick --who A|B --query "abba gimme" [--index 0]               search + click a song title
  panel --who A|B [--open true] [--tab queue|chat|lyrics]   Jam panel state (opens/switches tab with real clicks)
  chat-send --who A|B --text "Halo"                  open Chat tab, type text, press Enter
  chat-read --who A|B                                unread badge, active tab, and messages in the panel
  lyrics --who A|B                                   Lyrics tab state without changing the open tab
  lyrics-shift --who A|B --delta 0.25|-0.25          open Lyrics tab and click + or − with a real click
  queue-act --who A|B --index 0 --action play|remove   click a queued row's ▶ or ✕ in the Jam panel
  queue-drag --who A|B --from 2 --to 0|end [--keys true]   drag a queued row onto another (or Alt+Up/Down)
  tap --who A|B --selector CSS [--nth 0]   real click on any element (Playwright selector syntax)
  stall-worker --who A|B --ms 3000          keep the extension's service worker busy (fault injection)
  reload-extension --who A|B              reload the extension under the open tab (like chrome://extensions Reload)
  block-page --who A|B --ms 1000 [--before 0.6]   keep the page's main thread busy, now or that many seconds before the song's end
  panel-key --who A|B --target input|send|tab-queue|tab-chat|tab-lyrics --key " "   real key press on a panel element
  shot --who A|B --name label [--popup true]   screenshot into the evidence dir
  eval --who A|B --js "<expression>"           evaluate in the YTM page (read-only checks)
  offline --who A|B --on true|false            cut or restore that profile's network
  drift [--samples 20]             A/B position difference while both play the same song`;

const camel = s => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
function parse(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i];
  return flags;
}

const [cmd = 'help', ...rest] = process.argv.slice(2);
const flags = parse(rest);
try {
  let result;
  if (cmd === 'daemon') { await daemon(); }
  else if (cmd === 'help') console.log(HELP);
  else {
    if (cmd === 'up') result = await up(flags);
    else if (cmd === 'down') result = down();
    else {
      const args = Object.fromEntries(Object.entries(flags).map(([k, v]) => [camel(k), v === 'true' ? true : v]));
      result = await call(camel(cmd), args);
    }
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(`jamctl ${cmd}: ${error.message}`);
  process.exitCode = 1;
}
