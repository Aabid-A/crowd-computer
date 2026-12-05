import { describe, expect, it } from "vitest";
import type { Message } from "../protocol/messages.js";
import { MemoryStore } from "../raft/store.js";
import { ScaledClock, SimulatedClock } from "../transport/clock.js";
import { seededRandom } from "../transport/random.js";
import { SimulatedTransport } from "../transport/simulated.js";
import { runCoordinator } from "./node.js";

const IDS = ["a", "b", "c"];

/** Three coordinators, each on its own scaled clock over one base clock, as in scripts/cluster.ts. */
function cluster(seed: number) {
  const base = new SimulatedClock();
  const network = new SimulatedTransport<Message>({ clock: base, random: seededRandom(seed) });
  const clocks = IDS.map(() => new ScaledClock(base));
  const nodes = IDS.map((id, n) =>
    runCoordinator({ id, coordinators: IDS, clock: clocks[n]!, random: seededRandom(seed * 7 + n), store: new MemoryStore(), transport: network }),
  );
  const terms = () => nodes.map((node) => node.status().term);
  const leaders = () => nodes.filter((node) => node.status().role === "leader").map((node) => node.id);
  return { base, clocks, terms, leaders };
}

describe("cluster speed", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`slowing down and speeding up causes no election (seed ${seed})`, () => {
      const { base, clocks, terms, leaders } = cluster(seed);
      base.advance(5000);
      const settled = { terms: terms(), leaders: leaders() };
      expect(settled.leaders).toHaveLength(1);

      for (const scale of [0.3, 0.1, 1, 0.1, 0.5]) {
        // The supervisor tells each node in turn, a moment apart.
        for (const clock of clocks) {
          clock.setScale(scale);
          base.advance(1);
        }
        base.advance(20_000);
        expect({ scale, terms: terms(), leaders: leaders() }).toEqual({ scale, ...settled });
      }
    });
  }
});
