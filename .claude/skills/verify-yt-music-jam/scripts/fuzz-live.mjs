#!/usr/bin/env node
// Random real input on a live jamctl pair, with the Jam's invariants checked
// after every step. Needs `jamctl up` and a started Jam (see features/fuzz.md).
//
//   .claude/skills/verify-yt-music-jam/scripts/fuzz-live.mjs [--steps 40] [--seed 1] [--offline true]
//
// Checks after each step settles: both hold the same Now playing write;
// both players are on its song; each plays iff the Jam plays (or sits at
// the song's end); while both play the one song that streams here, drift is
// under 150 ms; no page errors were logged. Prints each step and a summary;
// exits 1 on any violation.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const J = join(HERE, 'jamctl.mjs');
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const STEPS = Number(arg('steps', 40));
let seed = Number(arg('seed', 1)) >>> 0 || 1;
const OFFLINE = arg('offline', 'true') === 'true';
const STREAMS = 'dQw4w9WgXcQ'; // the one song that reliably streams on datacenter IPs
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const pick = list => list[Math.floor(rand() * list.length)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jam = (...a) => JSON.parse(execFileSync('node', [J, ...a], { encoding: 'utf8', timeout: 90000 }));

const doctor = jam('doctor');
const evidence = doctor.evidence;
const errorsSeen = { A: 0, B: 0 };
const pageErrors = who => {
  const file = join(evidence, `console-${who}.log`);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n').filter(l => /pageerror/.test(l));
  const fresh = lines.slice(errorsSeen[who]);
  errorsSeen[who] = lines.length;
  return fresh;
};
pageErrors('A'); pageErrors('B');

const actions = [
  () => ['click', '--who', pick(['A', 'B']), '--control', pick(['play', 'play', 'next', 'prev'])],
  () => ['key', '--who', pick(['A', 'B']), '--key', pick([' ', 'j', 'k', 'Shift+ArrowRight'])],
  () => ['seek', '--who', pick(['A', 'B']), '--fraction', (0.05 + rand() * 0.9).toFixed(3)],
  () => ['seek', '--who', pick(['A', 'B']), '--fraction', '0.985'], // run into the song's end
  () => ['load', '--who', 'A', '--video-id', STREAMS], // back to the song that streams
  () => ['chat-send', '--who', pick(['A', 'B']), '--text', pick(['halo 👋', 'next dong', 'lagu ini enak', 'wkwk'])],
  ...(OFFLINE ? [() => ['offline', '--who', 'B', '--on', 'true']] : [])
];

const violations = [];
const status = who => jam('status', '--who', who);
for (let step = 1; step <= STEPS; step++) {
  const cmd = pick(actions)();
  let note = '';
  try { jam(...cmd); } catch (e) { note = ` (command failed: ${String(e.message).split('\n')[0].slice(0, 100)})`; }
  if (cmd[0] === 'offline') { await sleep(4000 + rand() * 20000); jam('offline', '--who', 'B', '--on', 'false'); note += ' then back online'; await sleep(22000); }
  await sleep(6000);
  // Settled: check the invariants.
  const check = () => {
  const [sa, sb] = [status('A'), status('B')];
  const probe = jam('probe');
  const a = sa.nowPlaying, b = sb.nowPlaying;
  const bad = [];
  if (sa.status !== 'live' || sb.status !== 'live') bad.push(`status A=${sa.status} B=${sb.status}`);
  if (!a || !b || a.v !== b.v || a.by !== b.by) bad.push(`Now playing differs: A v${a?.v} ${a?.videoId} / B v${b?.v} ${b?.videoId}`);
  for (const who of ['A', 'B']) {
    const np = who === 'A' ? a : b;
    const p = probe[who];
    if (!np || !p) continue;
    if (p.videoId !== np.videoId && !p.ad) bad.push(`${who} player on ${p.videoId}, Jam on ${np.videoId}`);
    const exp = np.playing ? np.pos + (p.now - np.at) / 1000 : np.pos;
    const atEnd = p.videoId === np.videoId && Number.isFinite(p.t) && np.playing && exp > (p.duration || Infinity) - 1;
    if (np.videoId === STREAMS && p.videoId === STREAMS && !atEnd && np.playing === p.paused) bad.push(`${who} ${p.paused ? 'paused' : 'playing'} while the Jam ${np.playing ? 'plays' : 'is paused'}`);
    for (const line of pageErrors(who)) bad.push(`${who} ${line.slice(25, 160)}`);
  }
  if (a?.playing && a.videoId === STREAMS && probe.A.videoId === STREAMS && probe.B.videoId === STREAMS && !probe.A.paused && !probe.B.paused) {
    const d = jam('drift', '--samples', '6');
    if (d.medianMs > 150) bad.push(`drift ${d.medianMs} ms`);
    note += ` drift ${d.medianMs} ms`;
  }
  return { bad, a };
  };
  // Eventual agreement is the invariant: a check that lands mid-change (a song
  // ending as we look) is re-checked once, 5 s later.
  let { bad, a } = check();
  if (bad.length) { await sleep(5000); ({ bad, a } = check()); if (!bad.length) note += ' (settled on re-check)'; }
  console.log(`${String(step).padStart(3)} ${cmd.join(' ')}${note} -> ${bad.length ? `VIOLATION ${bad.join('; ')}` : `ok (${a?.videoId} v${a?.v} ${a?.playing ? '▶' : '⏸'})`}`);
  if (bad.length) violations.push({ step, cmd: cmd.join(' '), bad });
}
console.log(`\n${STEPS - violations.length}/${STEPS} steps held every invariant; evidence in ${evidence}`);
process.exitCode = violations.length ? 1 : 0;
