// Mutation check: each mutant re-introduces one fixed bug into a copy of the
// extension (or relay); the named properties must fail on it. A property
// that passes on its mutant would not catch the bug coming back.
//   node --experimental-vm-modules test/sim/mutants.mjs [name-filter]
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './core.mjs';

const M = [
  { name: 'B03 empty slider read as 0', file: 'page.js', from: "slider.value === '' ? NaN : Number(slider.value)", to: 'Number(slider.value)', test: 'B03', files: ['sim-controls'] },
  { name: 'B04 seeks not clamped to the song', file: 'page.js', from: "intent({ kind: 'seek', pos: Math.min(end, Math.max(0, expectedPos() + delta)) });", to: "intent({ kind: 'seek', pos: Math.max(0, expectedPos() + delta) });", test: 'B04', files: ['sim-controls'] },
  { name: 'B05 panel keys reach the shortcuts', file: 'page.js', from: "if (path.some(node => node.id === 'ytm-jam-root')) return; // typing in the Jam panel", to: '', test: 'B05', files: ['sim-controls'] },
  { name: 'B28 seek pos not validated', file: 'background.js', from: "if (play && finite(intent.pos) !== undefined) setPlay(", to: 'if (play) setPlay(', test: 'B28', files: ['sim-controls'] },
  { name: 'B08 merge without last-writer-wins', file: 'background.js', from: 'if (incoming.play && newer(incoming.play, state.play)) state.play = incoming.play;', to: 'if (incoming.play) state.play = incoming.play;', test: 'B08', files: ['sim-songs'] },
  { name: 'B11 only the last pick counts', file: 'page.js', from: 'picks = userPicked ? recent.slice(match + 1) : recent;', to: 'picks = [];', test: 'B11', files: ['sim-songs'] },
  { name: 'B14 restore forgets the version counter', file: 'background.js', from: '  lamport = jam.lamport;', to: '  lamport = 0;', test: 'B14', files: ['sim-state'] },
  { name: 'B16 no chat history on join', file: 'background.js', from: "  if (message.t === 'hello') {\n    broadcast();\n    sendChatHistory();", to: "  if (message.t === 'hello') {\n    broadcast();", test: 'B16', files: ['sim-chat-lyrics'] },
  { name: 'B18 a total miss leaves lyrics loading', file: 'background.js', from: "  if (state.play?.videoId === videoId) pushLyrics();", to: '', test: 'B18', files: ['sim-chat-lyrics'] },
  { name: 'B18 a rate-limited miss is cached', file: 'background.js', from: 'if (complete && (ytm || lrclib.length)) cacheLyrics(videoId, result);', to: 'cacheLyrics(videoId, result);', test: 'B18', files: ['sim-chat-lyrics'] },
  { name: 'B20 unstarted players never kicked', file: 'page.js', from: '      if (!v || v.paused) kickStuck(key);', to: '', test: 'B20', files: ['sim-songs'] },
  { name: 'B22 lingering ended state counts anywhere', file: 'page.js', from: "(playerState() === 0 && expected > dur - END_GRACE)", to: '(playerState() === 0)', test: 'B22', files: ['sim-songs'] },
  { name: 'B23 no heartbeat', file: 'background.js', from: '  if (Date.now() - lastHeard > SILENT_MAX) {', to: '  if (false) {', test: 'B23', files: ['sim-state'] },
  { name: 'B24 one writer id for good', file: 'background.js', from: '  lamport = 0;\n  writer = crypto.randomUUID();', to: '  lamport = 0;', test: 'B24', files: ['sim-state'] },
  { name: 'B25 whole state in one frame', file: 'background.js', from: "  const { items, gone, ...core } = state;\n  send({ t: 'state', state: core });\n  sendChunked('gone', Object.entries(gone));\n  sendChunked('items', Object.entries(items));", to: "  send({ t: 'state', state });", test: 'B25', files: ['sim-state'] },
  { name: 'B26 end reported only once', file: 'page.js', from: '        if (Date.now() - follow.data.endedAt > ENDED_AGAIN) {', to: '        if (false) {', test: 'B26', files: ['sim-songs'] },
  { name: 'B27 seek-lead learning unbounded', file: 'page.js', from: 'const miss = Math.max(-SEEK_LEARN_STEP, Math.min(SEEK_LEARN_STEP, error));', to: 'const miss = error;', test: 'B27', files: ['sim-songs'] },
  { name: 'B29 names by arrival order', file: 'background.js', from: '    if (have === undefined || at > haveAt || (at === haveAt && name > have)) {', to: '    if (true) {', test: 'B29', files: ['sim-state'] },
  { name: 'B14 presses handled before the worker restored the Jam', file: 'background.js', from: '  newPort.onMessage.addListener(message => restoring.then(() => {', to: '  newPort.onMessage.addListener(message => Promise.resolve().then(() => {', test: 'B14', files: ['sim-state'] },
  { name: 'B30 end-window restart while still playing', file: 'page.js', from: "    if (follow.is('holding') || (target.playing && (!v || v.paused) && atMediaEnd(dur, expectedPos()))) {", to: "    if (follow.is('holding') || (target.playing && atMediaEnd(dur, expectedPos()))) {", test: 'B30', files: ['sim-songs'] },
  { name: 'B31 Play on a starting player sends pause', file: 'page.js', from: "    if (v && !v.paused) {\n      intent({ kind: 'pause', pos: v.currentTime });", to: "    if (v && (!v.paused || serverNow() <= target.at + 1000)) {\n      intent({ kind: 'pause', pos: v.currentTime });", test: 'B31', files: ['sim-songs'] },
  { name: 'B19 no stop when nothing comes next', file: 'background.js', from: "      endOfSong.go('ask', { key, timer: setTimeout(onEndWaitDue, END_STOP_AFTER) });", to: "      endOfSong.go('ask', { key, timer: setTimeout(() => {}, END_STOP_AFTER) });", test: 'B19', files: ['sim-songs'] },
  { name: 'B32 right-click menu row not remembered', file: 'page.js', from: 'const row = [anchored, menuRow].find(', to: 'const row = [anchored].find(', test: 'B32', files: ['sim-queue'] },
  { name: 'B32 untitled songs never looked up', file: 'background.js', from: '    if ((item.title && item.artist) || metaAsked.has(item.id) || !port) continue;', to: '    continue;', test: 'B32', files: ['sim-queue'] },
  { name: 'B32 lookups asked once per song, not per item', file: 'background.js', from: '    if ((item.title && item.artist) || metaAsked.has(item.id) || !port) continue;\n    metaAsked.add(item.id);', to: '    if ((item.title && item.artist) || metaAsked.has(item.videoId) || !port) continue;\n    metaAsked.add(item.videoId);', test: 'B32', files: ['sim-queue'] },
  { name: 'B32 a failed lookup never retried', file: 'page.js', from: 'for (const wait of META_RETRY) {', to: 'for (const wait of [0]) {', test: 'B32b', files: ['sim-queue'] },
  { name: 'B33 queue items merge first-write-wins', file: 'background.js', from: '  if (newer(orderStamp(incoming), orderStamp(have))) {', to: '  if (false) {', test: 'B33', files: ['sim-queue'] },
  { name: 'B33 lamport ignores item versions', file: 'background.js', from: '  for (const item of Object.values(state.items)) lamport = Math.max(lamport, orderStamp(item).v);', to: '', test: 'B33', files: ['sim-queue'] },
  { name: 'B34 no renumbering when a gap runs out', file: 'background.js', from: '        rest.splice(at, 0, item);\n        rest.forEach((other, i) => place(other, i));', to: '        place(item, order);', test: 'B34', files: ['sim-queue'] },
  { name: 'B35 order register without writer tie-break', file: 'background.js', from: 'newer(orderStamp(incoming), orderStamp(have))', to: 'orderStamp(incoming).v > orderStamp(have).v', test: 'B35', files: ['sim-queue'] },
  { name: 'B36 peer items merged unchecked', file: 'background.js', from: '    if (validItem(id, item)) state.items[id]', to: '    if (true) state.items[id]', test: 'B36', files: ['sim-queue'] },
  { name: 'B70 Pause only from the playing phases', file: 'page.js', from: '    if (v && !v.paused) {\n      intent({ kind: \'pause\'', to: '    if (follow.is(\'playing\', \'seeking\') && v && !v.paused) {\n      intent({ kind: \'pause\'', test: 'B70', files: ['sim-page'] },
  { name: 'B16 chat stamped straight from the clock estimate', file: 'background.js', from: '  lastChatAt = Math.max(serverNow(), lastChatAt + 1);', to: '  lastChatAt = serverNow();', test: 'B16', files: ['sim-chat-lyrics'] },
  { name: 'B21 play on a stuck tab pauses everyone', file: 'page.js', from: "    if (v && !v.paused) {\n      intent({ kind: 'pause', pos: v.currentTime });", to: "    if (true) {\n      intent({ kind: 'pause', pos: v?.currentTime });", test: 'B21', files: ['sim-songs'] },
  { name: 'B40 hostAway derives the alarm from the TTL alone', file: 'relay/worker.js', from: "      : state === 'hostAway' ? Math.min(data.expires, data.hostGoneAt + HOST_GRACE)", to: '      : data.expires', test: 'B40', files: ['sim-relay'] },
  { name: 'B41 an ended room keeps its alarm armed', file: 'relay/worker.js', from: "    if (due !== null) await this.state.storage.setAlarm(due);\n    else await this.state.storage.deleteAlarm();", to: "    if (due !== null) await this.state.storage.setAlarm(due);\n    else if (this.room.is('empty')) await this.state.storage.deleteAlarm();", test: 'B41', files: ['sim-relay'] },
  { name: 'B42 rehydration ignores hostGoneAt', file: 'relay/worker.js', from: "        else if (hostGoneAt) this.room.go('HOST_LEFT', { ...this.room.data, hostGoneAt });", to: '', test: 'B42', files: ['sim-relay'] },
  { name: 'B45 dismiss clears the session without leaving', file: 'background.js', from: "    if (message.type === 'dismiss') await leave();", to: "    if (message.type === 'dismiss') conn.go('leave');", test: 'B45', files: ['sim-worker'] },
  { name: 'B46 begin does not announce the end to the old room', file: 'background.js', from: "  if (session && session.role === 'host' && ws?.readyState === WebSocket.OPEN) ws.send('{\"t\":\"end\"}');", to: '', test: 'B46', files: ['sim-worker'] },
  { name: 'B47 the popup answers before the restore finished', file: 'background.js', from: "    // A popup message must meet the Jam that is coming back, not an idle\n    // worker that is still reading it from storage.\n    await restoring;", to: '', test: 'B47', files: ['sim-worker'] },
  { name: 'B48 the end-of-song wait ignores the queue', file: 'background.js', from: '  if (popHead()) return; // its new write clears the wait\n  const { key } = endOfSong.data;\n  endOfSong.go(\'due\');', to: '  endOfSong.go(\'due\');', test: 'B48', files: ['sim-worker'] },
  { name: 'B49 the unstarted-player kick fires at the end of a reported song', file: 'page.js', from: "        // an unstarted 0:00 prevents kicking the old song back to life (B49).\n        if (id !== target.videoId) {", to: "        // an unstarted 0:00 prevents kicking the old song back to life (B49).\n        if (id !== target.videoId || !v || v.readyState < 2) {", test: 'B49', files: ['sim-worker'] },
  { name: 'B49 Play at the end only counts the expected position', file: 'page.js', from: "    if (follow.is('holding') || (target.playing && (!v || v.paused) && atMediaEnd(dur, expectedPos()))) {", to: '    if (target.playing && (!v || v.paused) && atMediaEnd(dur, expectedPos())) {', test: 'B49', files: ['sim-worker'] },
  { name: 'B50 the lyrics answer is only served from the cache', file: 'background.js', from: "  const answer = cached || (lyrics.is('ready') && lyrics.data.videoId === videoId ? lyrics.data.result : null);", to: '  const answer = cached;', test: 'B50', files: ['sim-worker'] },
  { name: 'B51 the dead tab\'s YTM question is not flushed', file: 'background.js', from: "    port = null;\n    flushYtmWaiters(); // the tab that could answer is gone", to: '    port = null;', test: 'B51', files: ['sim-worker'] },
  { name: 'B54 an ended Jam leaves the panel', file: 'background.js', from: "  const shown = session || (conn.is('ended') ? conn.data : null);", to: '  const shown = session;', test: 'B54', files: ['sim-worker'] },
  { name: 'B55 a retry reads as connecting', file: 'background.js', from: "  if (conn.is('connecting')) return conn.data.attempt > 0 ? 'reconnecting' : 'connecting';", to: "  if (conn.is('connecting')) return 'connecting';", test: 'B55', files: ['sim-worker'] },
  { name: 'B56 a live socket keeps no retry count', file: 'background.js', from: "    conn.go('open', { session: conn.data.session, gen, attempt: 0 });", to: "    conn.go('open', { session: conn.data.session, gen });", test: 'B56', files: ['sim-worker'] },
  { name: 'B52 concurrent update checks do not join', file: 'background.js', from: "  if (updateCheck.is('checking')) return updateJob; // join the check in flight", to: '', test: 'B52', files: ['sim-worker'] },
  { name: 'B11 prior load settle window dropped on song switch', file: 'page.js', from: "const prevLoad = follow.is('loading') ? { videoId: follow.data.videoId, since: follow.data.since } : follow.data.prevLoad;", to: 'const prevLoad = null;', test: 'B11', files: ['sim-songs'] },
  { name: 'B60 blocked state survives target clear', file: 'page.js', from: "        if (!follow.is('idle')) follow.go('clear');", to: "        if (!follow.is('idle', 'blocked')) follow.go('clear');", test: 'B60', files: ['sim-page'] },
  { name: 'B61 paused or barrier start feeds seek-lead learning', file: 'page.js', from: "    follow.go('flow', { key, lastSeekAt: 0 });\n    stepPlaying(v, id);", to: "    follow.go('flow', { key, lastSeekAt: 0 });\n    follow.go('seek', { key, seekAt: Date.now() });", test: 'B61', files: ['sim-page'] },
  { name: 'B62 picks not cleared when target clears', file: 'page.js', from: '        picks = [];', to: '', test: 'B62', files: ['sim-page'] },
  { name: 'B63 loading state survives target clear', file: 'page.js', from: "        if (!follow.is('idle')) follow.go('clear');", to: "        if (!follow.is('idle', 'loading')) follow.go('clear');", test: 'B63', files: ['sim-page'] },
  { name: 'B64 newer write does not supersede reporting', file: 'page.js', from: "          if (!(follow.is('loading') && follow.data.videoId === target.videoId)) {", to: "          if (!(follow.is('loading') && follow.data.videoId === target.videoId) && !follow.is('reporting')) {", test: 'B64', files: ['sim-page'] },
  { name: 'B65 togglePlay treats missing video as playing', file: 'page.js', from: "    if (v && !v.paused) {\n      intent({ kind: 'pause', pos: v.currentTime });", to: "    if (!v?.paused) {\n      intent({ kind: 'pause', pos: v?.currentTime });", test: 'B65', files: ['sim-page'] },
  { name: 'B66 pointercancel leaves scrub stuck dragging', file: 'page.js', from: "    if (scrub.is('dragging')) scrubGo('cancel');", to: '', test: 'B66', files: ['sim-page'] },
  { name: 'B66 target clear leaves scrub stuck dragging', file: 'page.js', from: "        if (!scrub.is('idle')) scrubGo('clear');", to: '', test: 'B66', files: ['sim-page'] },
  { name: 'B67 stale drag settle timer ends second drag', file: 'page.js', from: "    const timer = setTimeout(() => {\n      if (scrub.is('settling') && scrub.data.timer === timer) scrubGo('done');\n    }, 400);\n    scrubGo('up', { timer });", to: "    setTimeout(() => { if (!scrub.is('idle')) scrubGo(scrub.is('dragging') ? 'cancel' : 'done'); }, 400);\n    scrubGo('up');", test: 'B67', files: ['sim-page'] },
  { name: 'B68 MessageChannel keeps spinning after leaving barrier', file: 'page.js', from: "    if (!follow.is('barrier')) return;", to: '', test: 'B68', files: ['sim-page'] },
  { name: 'B69 leaveNow does not clear page target', file: 'background.js', from: '  clearLyrics();\n  endOfSongReset();\n  pushTarget();\n  pushQueue();', to: '  clearLyrics();\n  endOfSongReset();\n  pushQueue();', test: 'B69', files: ['sim-page'] }
];

const filter = process.argv[2];
let killed = 0, total = 0;
for (const m of M.filter(m => !filter || m.name.includes(filter))) {
  total++;
  const dir = mkdtempSync(join(tmpdir(), 'jam-mutant-'));
  const ext = join(dir, 'extension');
  cpSync(join(ROOT, 'extension'), ext, { recursive: true });
  const relay = m.file.startsWith('relay/');
  if (relay) cpSync(join(ROOT, 'relay'), join(dir, 'relay'), { recursive: true });
  const base = relay ? dir : ext;
  const src = readFileSync(join(base, m.file), 'utf8');
  if (!src.includes(m.from)) { console.log(`BROKEN   ${m.name}: mutation text not found in ${m.file}`); rmSync(dir, { recursive: true }); continue; }
  writeFileSync(join(base, m.file), src.replace(m.from, m.to));
  const r = spawnSync('node', ['--experimental-vm-modules', '--no-warnings', '--test', '--test-reporter=spec', '--test-name-pattern', m.test, ...m.files.map(f => join(ROOT, 'test/props', `${f}.test.mjs`))], {
    env: { ...process.env, JAM_EXT: ext, ...(relay ? { JAM_RELAY: join(dir, m.file) } : {}), RUNS: process.env.RUNS || '30' }, encoding: 'utf8', timeout: 900000
  });
  // Killed means a named property failed, not that a file failed to load.
  const failed = new RegExp(`^✖ ${m.test}\\b`, 'm').test(r.stdout);
  if (failed) killed++;
  console.log(`${failed ? 'KILLED  ' : 'SURVIVED'} ${m.name}${failed ? '' : '  <- the property does not catch this bug'}`);
  rmSync(dir, { recursive: true });
}
console.log(`\n${killed}/${total} mutants killed`);
