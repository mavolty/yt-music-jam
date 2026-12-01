// Run many random Jams and tally which invariants break:
//   node --experimental-vm-modules test/sim/explore.mjs <count> <seed>
// Scenarios come from fc.sample(scenarioArb(), {numRuns: count, seed}), so
// `replay.mjs <count> <seed> <index>` re-runs any one with a trace. Worlds
// built from vm modules are not garbage-collected, so batches run in child
// processes.
import fc from 'fast-check';
import { fork } from 'node:child_process';
import { scenarioArb, runScenario } from './scenario.mjs';

const BATCH = 75; // each batch holds ~1 GB of uncollectable vm modules at its end
const [N = 100, seed = 42, from, to] = process.argv.slice(2).map(Number);

const rulesOf = r => new Set([
  ...r.violations.map(v => v.rule),
  ...r.problems.map(p => `converge: ${p.replace(/\b[A-H]\b/g, '_').replace(/[\d.]+/g, '#').slice(0, 60)}`)
]);

if (from !== undefined) {
  // Worker: run [from, to) and report.
  const specs = fc.sample(scenarioArb(), { numRuns: N, seed }).slice(from, to);
  const out = [];
  for (const [k, spec] of specs.entries()) {
    const r = await runScenario(spec);
    const rules = [...rulesOf(r)];
    if (rules.length) out.push({ i: from + k, rules, first: r.violations[0] || r.problems[0] || null, examples: Object.fromEntries(rules.map(rule => [rule, r.violations.find(v => v.rule === rule) || r.problems.find(p => rule.startsWith('converge'))])) });
  }
  process.send(out);
} else {
  const t0 = performance.now();
  const results = [];
  const starts = [];
  for (let start = 0; start < N; start += BATCH) starts.push(start);
  // Machines here are shared: two workers by default, EXPLORE_WORKERS for more.
  const PARALLEL = Number(process.env.EXPLORE_WORKERS) || 2;
  const runBatch = start => new Promise((resolve, reject) => {
      const child = fork(new URL(import.meta.url).pathname, [N, seed, start, Math.min(N, start + BATCH)].map(String), {
        execArgv: ['--experimental-vm-modules', '--no-warnings']
      });
      child.on('message', m => results.push(...m));
      child.on('exit', code => (code ? reject(new Error(`batch ${start} exited ${code}`)) : resolve()));
    });
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (starts.length) await runBatch(starts.shift());
  }));
  const tally = new Map();
  for (const r of results) for (const rule of r.rules) {
    const t = tally.get(rule) || { n: 0, first: r };
    t.n++;
    tally.set(rule, t);
  }
  console.log(`${N} scenarios (seed ${seed}) in ${Math.round(performance.now() - t0)} ms; ${results.length} with violations`);
  for (const [rule, t] of [...tally].sort((a, b) => b[1].n - a[1].n)) {
    console.log(String(t.n).padStart(5), rule);
    console.log(`        e.g. #${t.first.i} ${JSON.stringify(t.first.examples[rule]).slice(0, 280)}`);
  }
}
