// Randomized fault runs: each seed drives one cluster through lost, late,
// reordered and duplicated messages, partitions, crashes and restarts, while
// leaders accept log entries. The safety check runs after every step.
import { describe, expect, it } from "vitest";
import { seededRandom } from "../transport/random.js";
import { simulateCluster } from "./simulation.js";

const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1);
const STEPS = 100;

function faultRun(seed: number, size: number) {
  const ids = ["a", "b", "c", "d", "e"].slice(0, size);
  const cluster = simulateCluster(seed, ids);
  const { clock, transport, crashed, crash, restart, leaders } = cluster;
  const random = seededRandom(seed + 1_000_003 * size);
  const below = (n: number) => Math.floor(random() * n);
  const pick = (from: string[]) => from[below(from.length)];
  /** The faults this run injected, in order, to compare replays. */
  const schedule: string[] = [];

  for (let step = 0; step < STEPS; step++) {
    const roll = random();
    if (roll < 0.15) {
      const faults = { dropRate: random() * 0.3, delayMs: below(20), reorderMs: below(50), duplicateRate: random() * 0.2 };
      transport.setFaults(faults);
      schedule.push(`${clock.now()} faults ${JSON.stringify(faults)}`);
    } else if (roll < 0.25) {
      const side = ids.filter(() => random() < 0.5);
      transport.partition(side, ids.filter((id) => !side.includes(id)));
      schedule.push(`${clock.now()} partition ${side}`);
    } else if (roll < 0.35) {
      transport.heal();
      schedule.push(`${clock.now()} heal`);
    } else if (roll < 0.45) {
      const id = pick(ids.filter((id) => !crashed(id)));
      if (id) crash(id);
      schedule.push(`${clock.now()} crash ${id}`);
    } else if (roll < 0.6) {
      const id = pick(ids.filter(crashed));
      if (id) restart(id);
      schedule.push(`${clock.now()} restart ${id}`);
    }
    // Every coordinator that thinks it leads accepts, stale leaders included.
    for (const leader of leaders()) leader.accept(`${step}`);
    clock.advance(1 + below(100));
  }
  return { ...cluster, schedule };
}

describe("Raft under randomized faults", () => {
  const runs = [3, 5].flatMap((size) => SEEDS.map((seed) => [size, seed]));
  it.each(runs)("%i coordinators, seed %i", (size, seed) => {
    const { violations } = faultRun(seed!, size!);
    const replay = `npx vitest run src/raft/faults.test.ts -t "${size} coordinators, seed ${seed}$"`;
    expect(violations, `seed ${seed}, ${size} coordinators. Replay: ${replay}`).toEqual([]);
  });

  it("replays a seed identically", () => {
    const run = () => {
      const { transport, schedule } = faultRun(7, 5);
      return { schedule, trace: transport.trace };
    };

    expect(run()).toEqual(run());
  });
});
