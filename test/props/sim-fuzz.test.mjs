// The model-based property: in any Jam fast-check can build (2-6 people,
// both player bars, blocked and hidden tabs, buffering, cued loads, network
// drops, worker restarts, rejoins, and a random sequence of everything people
// do), every invariant in test/sim/check.mjs holds throughout, and once left
// alone everyone converges. A failure shrinks to a minimal scenario; re-run it
// with the printed seed/path, or trace it with test/sim/replay.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { scenarioArb, runScenario } from '../sim/scenario.mjs';

const RUNS = Number(process.env.FUZZ_RUNS || 150);

test('every invariant holds in random Jams, and they converge', async () => {
  await fc.assert(fc.asyncProperty(scenarioArb({ maxPeers: 6, maxSteps: 20 }), async spec => {
    const r = await runScenario(spec);
    const report = [...r.violations.map(v => `${v.rule} ${v.peer || ''} ${v.detail}`), ...r.problems.map(p => `converge: ${p}`)];
    assert.deepEqual(report, [], `${report.slice(0, 5).join('\n')}\n${r.summary()}`);
  }), { numRuns: RUNS });
});
