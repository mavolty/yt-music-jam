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
  { name: 'B18 a total miss leaves lyrics loading', file: 'background.js', from: "  else if (current) sendPage({ type: 'lyrics', lyrics: { videoId, status: 'ready', ...result, shift: currentShift(videoId) } });", to: '', test: 'B18', files: ['sim-chat-lyrics'] },
  { name: 'B18 a rate-limited miss is cached', file: 'background.js', from: 'if (complete && (ytm || lrclib.length)) cacheLyrics(videoId, result);', to: 'cacheLyrics(videoId, result);', test: 'B18', files: ['sim-chat-lyrics'] },
  { name: 'B20 unstarted players never kicked', file: 'page.js', from: '      if (target.playing && serverNow() >= target.at && (!v || v.paused)) kick();', to: '', test: 'B20', files: ['sim-songs'] },
  { name: 'B22 lingering ended state counts anywhere', file: 'page.js', from: "(playerState() === 0 && expected > dur - END_GRACE)", to: '(playerState() === 0)', test: 'B22', files: ['sim-songs'] },
  { name: 'B23 no heartbeat', file: 'background.js', from: '  if (Date.now() - lastHeard > SILENT_MAX) {', to: '  if (false) {', test: 'B23', files: ['sim-state'] },
  { name: 'B24 one writer id for good', file: 'background.js', from: '  lamport = 0;\n  writer = crypto.randomUUID();', to: '  lamport = 0;', test: 'B24', files: ['sim-state'] },
  { name: 'B25 whole state in one frame', file: 'background.js', from: "  const { items, gone, ...core } = state;\n  send({ t: 'state', state: core });\n  sendChunked('gone', Object.entries(gone));\n  sendChunked('items', Object.entries(items));", to: "  send({ t: 'state', state });", test: 'B25', files: ['sim-state'] },
  { name: 'B26 end reported only once', file: 'page.js', from: '    } else if (Date.now() - endedAt > ENDED_AGAIN) {', to: '    } else if (false) {', test: 'B26', files: ['sim-songs'] },
  { name: 'B27 seek-lead learning unbounded', file: 'page.js', from: 'const miss = Math.max(-SEEK_LEARN_STEP, Math.min(SEEK_LEARN_STEP, error));', to: 'const miss = error;', test: 'B27', files: ['sim-songs'] },
  { name: 'B29 names by arrival order', file: 'background.js', from: '    if (have === undefined || at > haveAt || (at === haveAt && name > have)) {', to: '    if (true) {', test: 'B29', files: ['sim-state'] },
  { name: 'B14 presses handled before the worker restored the Jam', file: 'background.js', from: '  newPort.onMessage.addListener(message => restoring.then(() => {', to: '  newPort.onMessage.addListener(message => Promise.resolve().then(() => {', test: 'B14', files: ['sim-state'] },
  { name: 'B30 end-window restart while still playing', file: 'page.js', from: 'expectedPos() > dur - END_HOLD && (!v || v.paused)) {', to: 'expectedPos() > dur - END_HOLD) {', test: 'B30', files: ['sim-songs'] },
  { name: 'B31 Play on a starting player sends pause', file: 'page.js', from: '      if (serverNow() > target.at + 1000) rawPlay();\n      return;', to: '      if (serverNow() > target.at + 1000) return void rawPlay();', test: 'B31', files: ['sim-songs'] },
  { name: 'B19 no stop when nothing comes next', file: 'background.js', from: '      setTimeout(stopIfStill, END_STOP_AFTER);', to: '', test: 'B19', files: ['sim-songs'] },
  { name: 'B32 right-click menu row not remembered', file: 'page.js', from: 'const row = [anchored, menuRow].find(', to: 'const row = [anchored].find(', test: 'B32', files: ['sim-queue'] },
  { name: 'B32 untitled songs never looked up', file: 'background.js', from: '    if ((item.title && item.artist) || metaAsked.has(item.id) || !port) continue;', to: '    continue;', test: 'B32', files: ['sim-queue'] },
  { name: 'B32 lookups asked once per song, not per item', file: 'background.js', from: '    if ((item.title && item.artist) || metaAsked.has(item.id) || !port) continue;\n    metaAsked.add(item.id);', to: '    if ((item.title && item.artist) || metaAsked.has(item.videoId) || !port) continue;\n    metaAsked.add(item.videoId);', test: 'B32', files: ['sim-queue'] },
  { name: 'B32 a failed lookup never retried', file: 'page.js', from: 'for (const wait of META_RETRY) {', to: 'for (const wait of [0]) {', test: 'B32b', files: ['sim-queue'] },
  { name: 'B33 queue items merge first-write-wins', file: 'background.js', from: '  if (newer(orderStamp(incoming), orderStamp(have))) {', to: '  if (false) {', test: 'B33', files: ['sim-queue'] },
  { name: 'B33 lamport ignores item versions', file: 'background.js', from: '  for (const item of Object.values(state.items)) lamport = Math.max(lamport, orderStamp(item).v);', to: '', test: 'B33', files: ['sim-queue'] },
  { name: 'B34 no renumbering when a gap runs out', file: 'background.js', from: '        rest.splice(at, 0, item);\n        rest.forEach((other, i) => place(other, i));', to: '        place(item, order);', test: 'B34', files: ['sim-queue'] },
  { name: 'B35 order register without writer tie-break', file: 'background.js', from: 'newer(orderStamp(incoming), orderStamp(have))', to: 'orderStamp(incoming).v > orderStamp(have).v', test: 'B35', files: ['sim-queue'] },
  { name: 'B36 peer items merged unchecked', file: 'background.js', from: '    if (validItem(id, item)) state.items[id]', to: '    if (true) state.items[id]', test: 'B36', files: ['sim-queue'] },
  { name: 'B21 play on a stuck tab pauses everyone', file: 'page.js', from: '    if (target.playing && v?.paused) {', to: '    if (false) {', test: 'B21', files: ['sim-songs'] }
];

const filter = process.argv[2];
let killed = 0, total = 0;
for (const m of M.filter(m => !filter || m.name.includes(filter))) {
  total++;
  const dir = mkdtempSync(join(tmpdir(), 'jam-mutant-'));
  const ext = join(dir, 'extension');
  cpSync(join(ROOT, 'extension'), ext, { recursive: true });
  const src = readFileSync(join(ext, m.file), 'utf8');
  if (!src.includes(m.from)) { console.log(`BROKEN   ${m.name}: mutation text not found in ${m.file}`); rmSync(dir, { recursive: true }); continue; }
  writeFileSync(join(ext, m.file), src.replace(m.from, m.to));
  const r = spawnSync('node', ['--experimental-vm-modules', '--no-warnings', '--test', '--test-name-pattern', m.test, ...m.files.map(f => join(ROOT, 'test/props', `${f}.test.mjs`))], {
    env: { ...process.env, JAM_EXT: ext, RUNS: process.env.RUNS || '30' }, encoding: 'utf8', timeout: 900000
  });
  // Killed means a named property failed, not that a file failed to load.
  const failed = new RegExp(`^✖ ${m.test}\\b`, 'm').test(r.stdout);
  if (failed) killed++;
  console.log(`${failed ? 'KILLED  ' : 'SURVIVED'} ${m.name}${failed ? '' : '  <- the property does not catch this bug'}`);
  rmSync(dir, { recursive: true });
}
console.log(`\n${killed}/${total} mutants killed`);
