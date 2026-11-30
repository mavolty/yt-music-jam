// Sample one peer's sync loop during a window of a replayed scenario:
//   node --experimental-vm-modules test/sim/trace.mjs <count> <seed> <index> <peer> <fromSec> <toSec>
import fc from 'fast-check';
import { scenarioArb, runScenario } from './scenario.mjs';
import { expectedAt } from './check.mjs';

const [N, seed, index] = process.argv.slice(2, 5).map(Number);
const [label, from, to] = [process.argv[5], Number(process.argv[6]), Number(process.argv[7])];
const spec = fc.sample(scenarioArb(), { numRuns: N, seed })[index];
await runScenario(spec, {
  hook: world => {
    const peer = world.peers.find(p => p.label === label);
    const tick = () => {
      const t = (world.sim.now % 1e7) / 1000;
      if (t >= from && t <= to) {
        const target = peer.panel.target;
        const pl = world.player(peer);
        const dbg = peer.tab.context.__jamDebug || {};
        const exp = target ? expectedAt(target, world.sim.now) : null;
        console.log(`${t.toFixed(1)}s exp=${exp?.toFixed(3) ?? '-'} t=${pl.time.toFixed(3)} err=${exp === null ? '-' : (pl.time - exp).toFixed(3)} s${pl.state} rs${pl.readyState} rate=${pl.rate.toFixed(3)} paused=${pl.paused} smoothed=${dbg.smoothed?.toFixed(3)} lead=${dbg.seekLead?.toFixed(3)}`);
      }
      world.sim.after(200, tick, 'trace');
    };
    tick();
  }
});
