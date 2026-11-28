// Isolated world: relays between page.js (main world) and the background
// session, and draws the Jam panel. Strings only cross the world boundary.

const TO_PAGE = 'ytm-jam:to-page';
const FROM_PAGE = 'ytm-jam:from-page';

let port = null;
let jam = null;
let chatMessages = [];
let unread = 0;
let activeTab = 'queue';
let lastJamCode = null;
let lastNames = '';

function toPage(message) {
  document.dispatchEvent(new CustomEvent(TO_PAGE, { detail: JSON.stringify(message) }));
}

function connect() {
  port = chrome.runtime.connect({ name: 'ytm-jam' });
  port.onMessage.addListener(message => {
    if (message.type === 'jam') render(message.jam);
    else if (message.type === 'chat') onChat(message.messages, message.live);
    else toPage(message);
  });
  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(connect, 200); // service worker restarted
  });
  port.postMessage({ type: 'hello' });
}

document.addEventListener(FROM_PAGE, event => {
  const message = JSON.parse(event.detail);
  if (message.type === 'toast') return toast(message.text);
  port?.postMessage(message);
});

connect();

// ---------- panel ----------

const PEER_COLORS = ['#ffb59a', '#7be0b0', '#8fd3ff', '#ffd67a', '#ff9ec4', '#9be8d8', '#f4b8ff'];
const GROUP_WINDOW_MS = 2 * 60 * 1000;

const host = document.createElement('div');
host.id = 'ytm-jam-root';
const shadow = host.attachShadow({ mode: 'open' });
shadow.innerHTML = `
<style>
  :host { all: initial; }
  .wrap {
    --ink: #17131f; --surface: #221c2d; --line: #352c44;
    --text: #f3eef8; --muted: #a59bb3; --me: #c9b6ff; --them: #ffb59a;
    position: fixed; left: 20px; bottom: 92px; z-index: 2147483000;
    font: 14px/1.4 Roboto, "YouTube Sans", system-ui, sans-serif; color: var(--text);
    display: flex; flex-direction: column; align-items: flex-start; gap: 10px;
  }
  .wrap[hidden] { display: none; }
  .pill {
    display: flex; align-items: center; gap: 10px; padding: 8px 14px 8px 8px;
    background: var(--ink); border: 1px solid var(--line); border-radius: 999px;
    color: inherit; font: inherit; cursor: pointer;
    box-shadow: 0 10px 30px rgba(10, 4, 20, .5);
  }
  .pill:focus-visible, button:focus-visible, input:focus-visible { outline: 2px solid var(--me); outline-offset: 2px; }
  .faces { display: flex; }
  .face {
    width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center;
    font-weight: 700; font-size: 12px; color: var(--ink); border: 2px solid var(--ink);
  }
  .face.me { background: var(--me); }
  .face.them { background: var(--them); margin-left: -8px; }
  .face.more { background: var(--line); color: var(--text); font-size: 11px; }
  .face.empty { background: transparent; border: 2px dashed var(--muted); color: var(--muted); }
  .label { font-weight: 500; }
  .sub { color: var(--muted); font-size: 12px; }
  .badge {
    min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
    background: #ff6b8b; color: var(--ink); font-size: 11px; font-weight: 700;
    display: inline-grid; place-items: center; box-sizing: border-box;
  }
  .badge[hidden] { display: none; }
  .live { width: 8px; height: 8px; border-radius: 50%; background: #7be0b0; }
  .live.off { background: #f0a35e; animation: blink 1s steps(2) infinite; }
  @keyframes blink { 50% { opacity: .2; } }
  @media (prefers-reduced-motion: reduce) { .live.off { animation: none; } }

  .card {
    width: 340px; max-height: min(520px, 70vh); overflow: hidden;
    display: flex; flex-direction: column;
    background: var(--surface); border: 1px solid var(--line); border-radius: 18px;
    box-shadow: 0 18px 50px rgba(10, 4, 20, .55);
  }
  .card[hidden] { display: none; }
  .head { flex-shrink: 0; padding: 14px 16px 8px; display: flex; justify-content: space-between; align-items: baseline; }
  .head h2 { margin: 0; font-size: 16px; font-weight: 700; }
  .code { color: var(--muted); font-size: 12px; letter-spacing: .08em; }

  .tabs {
    flex-shrink: 0; display: flex; gap: 4px; padding: 0 12px;
    border-bottom: 1px solid var(--line);
  }
  .tab {
    position: relative; display: inline-flex; align-items: center; gap: 6px;
    padding: 8px 12px; border: 0; border-bottom: 2px solid transparent; margin-bottom: -1px;
    background: transparent; color: var(--muted); font: inherit; font-size: 13px; font-weight: 600;
    cursor: pointer;
  }
  .tab:hover { color: var(--text); }
  .tab[aria-selected="true"] { color: var(--text); border-bottom-color: var(--me); }
  .tab-badge {
    min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px;
    background: #ff6b8b; color: var(--ink); font-size: 10px; font-weight: 700;
    display: inline-grid; place-items: center; box-sizing: border-box;
  }
  .tab-badge[hidden] { display: none; }

  .panel { flex: 1; min-height: 0; }
  .panel-queue { overflow-y: auto; padding-top: 8px; }
  .panel-chat { display: flex; flex-direction: column; }
  .panel[hidden] { display: none; }

  ol { list-style: none; margin: 0; padding: 4px 8px 10px; }
  li {
    display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; gap: 10px; align-items: center;
    padding: 6px 8px; border-radius: 12px; border-left: 3px solid var(--who);
  }
  li:hover { background: rgba(255,255,255,.04); }
  li img { width: 40px; height: 40px; border-radius: 6px; object-fit: cover; background: var(--line); }
  .t { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .a { color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .a b { color: var(--who); font-weight: 500; }
  .acts { display: flex; gap: 2px; }
  .acts button {
    width: 30px; height: 30px; border: 0; border-radius: 50%; background: transparent;
    color: var(--muted); cursor: pointer; font-size: 15px;
  }
  .acts button:hover { background: rgba(255,255,255,.08); color: var(--text); }
  .now { margin: 0 8px 4px; }
  .now li { border-left-color: transparent; background: rgba(201,182,255,.08); }
  .empty-note { padding: 6px 16px 18px; color: var(--muted); font-size: 13px; margin: 0; }

  .chat-list {
    flex: 1; min-height: 180px; overflow-y: auto; padding: 10px 14px;
    display: flex; flex-direction: column;
  }
  .chat-empty { margin: auto 0; padding: 24px 8px; text-align: center; color: var(--muted); font-size: 13px; }
  .chat-msg { margin-top: 10px; }
  .chat-msg:first-child { margin-top: 0; }
  .chat-msg.grouped { margin-top: 3px; }
  .chat-meta { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 2px; }
  .chat-name { font-size: 12px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chat-time { flex-shrink: 0; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .chat-line { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .chat-text { font-size: 13.5px; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
  .chat-form {
    flex-shrink: 0; display: flex; gap: 8px; padding: 10px 12px;
    border-top: 1px solid var(--line); background: var(--surface);
  }
  .chat-input {
    flex: 1; min-width: 0; padding: 8px 10px; border-radius: 10px;
    border: 1px solid var(--line); background: var(--ink); color: var(--text);
    font: inherit; font-size: 13.5px;
  }
  .chat-input::placeholder { color: var(--muted); }
  .chat-send {
    flex-shrink: 0; padding: 0 12px; border: 0; border-radius: 10px;
    background: var(--me); color: var(--ink); font: inherit; font-size: 13px; font-weight: 700;
    cursor: pointer;
  }
  .chat-send:disabled { opacity: .45; cursor: default; }

  .toasts { display: flex; flex-direction: column; gap: 6px; }
  .toast {
    max-width: 340px; overflow-wrap: anywhere;
    background: var(--ink); border: 1px solid var(--line); border-radius: 12px;
    padding: 10px 14px; box-shadow: 0 10px 30px rgba(10,4,20,.5);
  }
</style>
<div class="wrap" hidden>
  <div class="toasts"></div>
  <section class="card" hidden aria-label="Jam panel">
    <div class="head"><h2>Your Jam</h2><span class="code"></span></div>
    <div class="tabs" role="tablist" aria-label="Jam sections">
      <button class="tab" role="tab" id="tab-queue" data-tab="queue" aria-selected="true" aria-controls="panel-queue"><span class="tab-label">Queue</span></button>
      <button class="tab" role="tab" id="tab-chat" data-tab="chat" aria-selected="false" aria-controls="panel-chat"><span class="tab-label">Chat</span><span class="tab-badge" hidden></span></button>
    </div>
    <div class="panel panel-queue" role="tabpanel" id="panel-queue" data-panel="queue" aria-labelledby="tab-queue">
      <ol class="now"></ol>
      <ol class="queue"></ol>
      <p class="empty-note" hidden>Use "Add to queue" or "Play next" on any song to line it up for everyone. When the queue is empty, the host's autoplay picks.</p>
    </div>
    <div class="panel panel-chat" role="tabpanel" id="panel-chat" data-panel="chat" aria-labelledby="tab-chat" hidden>
      <div class="chat-list" role="log" aria-live="polite"></div>
      <form class="chat-form">
        <input class="chat-input" type="text" maxlength="500" placeholder="Message the Jam…" autocomplete="off" aria-label="Chat message">
        <button class="chat-send" type="submit">Send</button>
      </form>
    </div>
  </section>
  <button class="pill" aria-expanded="false">
    <span class="faces"></span>
    <span><span class="label"></span><br><span class="sub"></span></span>
    <span class="badge" hidden></span>
    <span class="live"></span>
  </button>
</div>`;

const $ = selector => shadow.querySelector(selector);
const $$ = selector => [...shadow.querySelectorAll(selector)];
const wrap = $('.wrap');
const card = $('.card');
const pill = $('.pill');
const chatListEl = $('.chat-list');
const chatForm = $('.chat-form');
const chatInput = $('.chat-input');
const chatSendBtn = $('.chat-send');

const chatVisible = () => !card.hidden && activeTab === 'chat';

function clearUnread() {
  if (!unread) return;
  unread = 0;
  renderBadge();
}

function renderBadge() {
  const show = unread > 0;
  const text = !show ? '' : unread > 99 ? '99+' : String(unread);
  for (const node of [$('.pill .badge'), $('.tab-badge')]) {
    node.hidden = !show;
    node.textContent = text;
  }
}

function scrollChatBottom() {
  chatListEl.scrollTop = chatListEl.scrollHeight;
}

function selectTab(name) {
  const tabs = $$('[role="tab"]');
  if (!tabs.some(t => t.dataset.tab === name)) return;
  activeTab = name;
  for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.tab === name));
  for (const p of $$('[role="tabpanel"]')) p.hidden = p.dataset.panel !== name;
  if (chatVisible()) {
    clearUnread();
    scrollChatBottom();
  }
}

pill.addEventListener('click', () => {
  card.hidden = !card.hidden;
  pill.setAttribute('aria-expanded', String(!card.hidden));
  if (chatVisible()) {
    clearUnread();
    scrollChatBottom();
  }
});

$('.tabs').addEventListener('click', event => {
  const tab = event.target.closest('[role="tab"]');
  if (tab) selectTab(tab.dataset.tab);
});

function onTabKey(event) {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  const tabs = $$('[role="tab"]');
  const i = tabs.indexOf(event.composedPath()[0]?.closest?.('[role="tab"]'));
  if (i < 0) return;
  event.preventDefault();
  const next = tabs[(i + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
  selectTab(next.dataset.tab);
  next.focus();
}

// No key pressed inside the panel (chat input, Send, tabs) may reach YouTube
// Music's shortcuts. YTM listens in the capture phase and sees the event
// retargeted to #ytm-jam-root, so stop it at window capture; default actions
// (typing, Enter submitting, Space clicking a button) still happen. That also
// stops the event before any listener inside the panel, so tab keys are
// handled here.
for (const type of ['keydown', 'keypress', 'keyup']) {
  window.addEventListener(type, event => {
    if (!event.composedPath().includes(host)) return;
    event.stopImmediatePropagation();
    if (type === 'keydown') onTabKey(event);
  }, true);
}

chatForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!jam || jam.status === 'ended') return;
  const text = chatInput.value.trim();
  if (!text || text.length > 500) return;
  chatInput.value = '';
  port?.postMessage({ type: 'chat', text });
});

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'style') node.style.cssText = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  node.append(...children.filter(c => c != null));
  return node;
}

const initial = name => (name || '?').trim().charAt(0).toUpperCase() || '?';

function peerColor(peerId) {
  if (peerId === jam?.me) return 'var(--me)';
  let h = 2166136261;
  for (let i = 0; i < peerId.length; i++) {
    h ^= peerId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return PEER_COLORS[(h >>> 0) % PEER_COLORS.length];
}

function formatTime(at) {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function senderName(msg) {
  return jam?.names?.[msg.by] || msg.name || 'Guest';
}

function truncate(text, max) {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

function renderChat(forceScroll = false) {
  const atBottom = chatListEl.scrollHeight - chatListEl.scrollTop - chatListEl.clientHeight < 40;
  if (!chatMessages.length) {
    chatListEl.replaceChildren(el('p', { class: 'chat-empty' }, 'No messages yet. Say hi to your Jam!'));
    return;
  }
  const nodes = [];
  let prev = null;
  for (const msg of chatMessages) {
    const grouped = Boolean(prev && prev.by === msg.by && msg.at - prev.at >= 0 && msg.at - prev.at <= GROUP_WINDOW_MS);
    const time = formatTime(msg.at);
    const textEl = el('div', { class: 'chat-text' });
    textEl.textContent = msg.text;
    if (grouped) {
      nodes.push(el('div', { class: 'chat-msg grouped' },
        el('div', { class: 'chat-line' },
          textEl,
          el('span', { class: 'chat-time' }, time))));
    } else {
      const nameEl = el('span', { class: 'chat-name', style: `color: ${peerColor(msg.by)}` });
      nameEl.textContent = senderName(msg);
      nodes.push(el('div', { class: 'chat-msg' },
        el('div', { class: 'chat-meta' }, nameEl, el('span', { class: 'chat-time' }, time)),
        textEl));
    }
    prev = msg;
  }
  chatListEl.replaceChildren(...nodes);
  if (forceScroll || atBottom) scrollChatBottom();
}

function onChat(messages, live = []) {
  chatMessages = Array.isArray(messages) ? messages : [];
  if (!chatMessages.length && unread) {
    unread = 0;
    renderBadge();
  }
  const hasMine = live.some(m => m.by === jam?.me);
  renderChat(hasMine);
  if (!chatVisible()) {
    for (const msg of live) {
      if (msg.by === jam?.me) continue;
      unread += 1;
      toast(`${senderName(msg)}: ${truncate(msg.text, 80)}`, 4000);
    }
    renderBadge();
  }
}

function songRow(song, { who, mine, actions }) {
  return el('li', { style: `--who: ${mine ? 'var(--me)' : 'var(--them)'}` },
    el('img', { src: song.art || `https://i.ytimg.com/vi/${song.videoId}/mqdefault.jpg`, alt: '' }),
    el('div', {},
      el('div', { class: 't', title: song.title || '' }, song.title || 'Unknown song'),
      el('div', { class: 'a' }, song.artist || '', who ? ' ' : '', who ? el('b', {}, `${mine ? 'you' : who} added`) : null)),
    actions || el('span'));
}

function renderFaces() {
  const peers = jam.partnerPeers || jam.partners.map(name => ({ peer: name, name }));
  const nodes = [el('span', { class: 'face me', title: 'You' }, initial(jam.myName))];
  if (!peers.length) {
    nodes.push(el('span', { class: 'face them empty', title: 'Waiting' }, '?'));
  } else {
    for (const p of peers.slice(0, 3)) {
      nodes.push(el('span', { class: 'face them', style: `background: ${peerColor(p.peer)}`, title: p.name }, initial(p.name)));
    }
    if (peers.length > 3) {
      nodes.push(el('span', { class: 'face them more', title: peers.slice(3).map(p => p.name).join(', ') }, `+${peers.length - 3}`));
    }
  }
  $('.faces').replaceChildren(...nodes);
}

function render(next) {
  jam = next;
  const active = jam && jam.status !== 'idle';
  wrap.hidden = !active;
  if (!active || jam.code !== lastJamCode) {
    lastJamCode = active ? jam.code : null;
    unread = 0;
    if (!active) chatMessages = [];
    renderBadge();
  }
  if (!active) return;

  renderFaces();

  const partnerCount = jam.partners.length;
  const partnerNames = partnerCount <= 2 ? jam.partners.join(' & ')
    : `${jam.partners.slice(0, 2).join(', ')} +${partnerCount - 2}`;
  const label = jam.status === 'ended' ? 'Jam ended'
    : partnerCount ? `Jamming with ${partnerNames}`
    : jam.role === 'host' ? 'Waiting for guests' : 'Joining the Jam';
  $('.label').textContent = label;
  $('.sub').textContent = jam.status === 'reconnecting' ? 'Reconnecting…'
    : jam.status === 'ended' ? 'Playback is yours again'
    : `Code ${jam.code}`;
  $('.live').className = jam.status === 'live' ? 'live' : 'live off';
  $('.code').textContent = jam.code;

  const disabled = jam.status === 'ended';
  chatInput.disabled = disabled;
  chatSendBtn.disabled = disabled;

  const np = jam.nowPlaying;
  $('.now').replaceChildren(...(np?.videoId ? [songRow(np, { who: null })] : []));
  $('.queue').replaceChildren(...jam.queue.map(item => {
    const mine = item.by === jam.me;
    return songRow(item, {
      who: item.byName || 'Guest', mine,
      actions: el('span', { class: 'acts' },
        el('button', { title: 'Play now', 'aria-label': `Play ${item.title} now`, onclick: () => intent({ kind: 'jump', id: item.id }) }, '▶'),
        el('button', { title: 'Remove', 'aria-label': `Remove ${item.title}`, onclick: () => intent({ kind: 'remove', id: item.id }) }, '✕'))
    });
  }));
  $('.empty-note').hidden = jam.queue.length > 0;
  // Sender names come with the Jam; redraw the chat only when they change.
  const names = JSON.stringify(jam.names || {});
  if (names !== lastNames) {
    lastNames = names;
    renderChat();
  }
}

function intent(value) {
  port?.postMessage({ type: 'intent', intent: value });
}

function toast(text, duration = 2600) {
  const node = el('div', { class: 'toast', role: 'status' });
  node.textContent = text;
  $('.toasts').append(node);
  setTimeout(() => node.remove(), duration);
}

(document.body ? Promise.resolve() : new Promise(r => addEventListener('DOMContentLoaded', r, { once: true })))
  .then(() => document.body.append(host));
