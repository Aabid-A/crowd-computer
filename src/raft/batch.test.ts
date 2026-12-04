import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_BATCH_BYTES } from "./raft.js";
import { simulateCluster } from "./simulation.js";

/** A command of about 100 KB, so 12 of them make about 1.2 MB of log. */
const bigCommand = (n: number) => ({ n, payload: "x".repeat(100_000) });

describe("append-entries batches", () => {
  it("a coordinator that missed over 1 MiB of log catches up in batches under the cap", () => {
    const cluster = simulateCluster(7);
    cluster.clock.advance(1000);
    const leader = cluster.leaders()[0]!;
    const lagging = ["a", "b", "c"].find((id) => id !== leader.id)!;
    cluster.crash(lagging);
    for (let n = 0; n < 12; n++) leader.accept(bigCommand(n));
    cluster.clock.advance(1000);
    expect(leader.commitIndex).toBe(12);

    cluster.restart(lagging);
    cluster.clock.advance(1500);

    const sizes = cluster.transport.trace.flatMap((event) =>
      event.type === "sent" && event.message.type === "append-entries-request"
        ? [JSON.stringify(event.message.entries).length]
        : [],
    );
    expect(Math.max(...sizes)).toBeLessThanOrEqual(DEFAULT_MAX_BATCH_BYTES);
    const current = cluster.leaders()[0]!;
    const follower = cluster.rafts.get(lagging)!;
    expect(follower.log).toEqual(current.log);
    expect(follower.commitIndex).toBe(current.commitIndex);
    expect(cluster.violations).toEqual([]);
    // The safety check reads every log entry after every step, which is slow with big ones.
  }, 20_000);

  it("still sends a single log entry larger than the cap", () => {
    const cluster = simulateCluster(8);
    cluster.clock.advance(1000);
    const leader = cluster.leaders()[0]!;
    leader.accept({ payload: "x".repeat(DEFAULT_MAX_BATCH_BYTES + 1) });
    cluster.clock.advance(1000);
    expect(leader.commitIndex).toBe(1);
    for (const raft of cluster.rafts.values()) expect(raft.log).toHaveLength(1);
  });
});
