// Re-run one sampled scenario with a trace: node --experimental-vm-modules test/sim/replay.mjs <N> <seed> <index>
import fc from 'fast-check';
import { scenarioArb, runScenario } from './scenario.mjs';
const [N, seed, index] = process.argv.slice(2).map(Number);
const spec = fc.sample(scenarioArb(), { numRuns: N, seed })[index];
if (process.env.SPEC) console.log(JSON.stringify(spec));
const r = await runScenario(spec, { trace: true });
console.log('peers', spec.n, 'hostAutoplay', spec.hostAutoplay, 'strict', spec.strict, JSON.stringify(spec.peers.slice(0, spec.n)));
console.log(r.log.join('\n'));
console.log('--- violations'); for (const v of r.violations) console.log(`${(v.at % 1e7) / 1000}s ${v.rule} ${v.peer || ''} ${v.detail}`);
console.log('--- problems'); for (const p of r.problems) console.log(p);
console.log('--- end'); console.log(r.summary());
const which = process.env.PEER;
if (which) console.log(`--- log ${which}\n` + r.world.peers.find(p => p.label === which).log.slice(-40).map(l => `${(Number(l.split(' ')[0]) % 1e7) / 1000}s ${l.split(' ').slice(1).join(' ')}`).join('\n'));
