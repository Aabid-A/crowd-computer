import { describe, expect, it } from "vitest";
import type { JobSpec } from "../protocol/messages.js";
import { computeTile } from "../jobs/mandelbrot.js";
import { encodeValues } from "../protocol/values.js";
import { lyingCompute } from "../chaos/lie.js";
import { seededRandom } from "../transport/random.js";
import { Scheduler, type SchedulerAction } from "./scheduler.js";

const JOB: JobSpec = { id: "j", width: 8, height: 4, tileSize: 4, centerX: 0, centerY: 0, pixelSize: 0.5, maxIterations: 20 };

const scheduler = () => {
  const s = new Scheduler({ random: seededRandom(1), leaseMs: 1000 });
  s.commit({ type: "job", job: JOB });
  return s;
};
const assigned = (actions: SchedulerAction[]) => actions.flatMap((a) => (a.type === "assign" ? [a.tile] : []));
const proposed = (actions: SchedulerAction[]) => actions.flatMap((a) => (a.type === "propose" ? [a.command] : []));
const result = (tile: number, workers = ["w1", "w2"], rejected: string[] = []) =>
  ({ type: "tile-result", job: "j", tile, workers, rejected, iterations: computeTile(JOB, tile) }) as const;
const answer = (s: Scheduler, now: number, worker: string, tile: number, iterations = computeTile(JOB, tile)) =>
  s.result(now, worker, "j", tile, iterations);

describe("scheduler", () => {
  it("leases each tile to two workers to check each other, one tile per worker", () => {
    const s = scheduler();
    const [first] = assigned(s.heartbeat(0, "w1"));
    expect(s.heartbeat(100, "w1")).toEqual([]);
    expect(assigned(s.heartbeat(100, "w2"))).toEqual([first]);
    const [third] = assigned(s.heartbeat(100, "w3"));
    expect(third).not.toBe(first);
    expect(assigned(s.heartbeat(100, "w4"))).toEqual([third]);
    expect(s.heartbeat(100, "w5")).toEqual([]);
  });

  it("gives a tile to another worker when its lease expires or its worker leaves", () => {
    const s = scheduler();
    const [tile] = assigned(s.heartbeat(0, "w1"));
    expect(s.deadline).toBe(1000);
    s.heartbeat(0, "w2");
    s.heartbeat(0, "w3");
    s.heartbeat(0, "w4");
    expect(assigned(s.heartbeat(1000, "w5"))).toHaveLength(1);
    s.release("w5");
    expect(assigned(s.heartbeat(1000, "w6"))).toHaveLength(1);
    expect([tile, tile === 0 ? 1 : 0]).toContain(assigned(s.heartbeat(1000, "w7"))[0]);
  });

  it("proposes a tile once two workers agree, naming both", () => {
    const s = scheduler();
    const [tile] = assigned(s.heartbeat(0, "w1"));
    s.heartbeat(0, "w2");
    const first = answer(s, 10, "w1", tile!);
    expect(proposed(first)).toEqual([]);
    expect(assigned(first)).toHaveLength(1);
    expect(proposed(answer(s, 20, "w2", tile!))).toEqual([result(tile!, ["w1", "w2"])]);
    expect(answer(s, 30, "w1", tile!)).toEqual([]);
  });

  it("asks a third worker when two disagree, and stops leasing to the liar", () => {
    const s = scheduler();
    const [tile] = assigned(s.heartbeat(0, "honest"));
    s.heartbeat(0, "liar");
    answer(s, 10, "honest", tile!);
    answer(s, 10, "liar", tile!, lyingCompute(1)(JOB, tile!));
    // Both earlier workers moved on to the other tile; a third checks this one.
    expect(assigned(s.heartbeat(10, "third"))).toEqual([tile]);
    expect(proposed(answer(s, 20, "third", tile!))).toEqual([result(tile!, ["honest", "third"], ["liar"])]);
    expect(s.liars).toEqual(["liar"]);
    expect(s.leases.map((lease) => lease.worker)).not.toContain("liar");
    expect(s.heartbeat(30, "liar")).toEqual([]);
  });

  it("accepts a result only from a worker holding a live lease on the tile", () => {
    const s = scheduler();
    const [tile] = assigned(s.heartbeat(0, "honest"));
    expect(answer(s, 1, "attacker", tile!)).toEqual([]);
    const unleased = tile === 0 ? 1 : 0;
    expect(answer(s, 1, "honest", unleased)).toEqual([]);
    expect(answer(s, 1000, "honest", tile!)).toEqual([]);
  });

  it("leases a straggler's tile to another worker before its lease expires", () => {
    const s = new Scheduler({ random: seededRandom(1), leaseMs: 10_000 });
    s.commit({ type: "job", job: { ...JOB, width: 40, height: 4 } });
    // Time ten tiles at 100 ms each, so the median is 100 ms.
    let now = 0;
    for (let n = 0; n < 5; n++) {
      const [tile] = assigned(s.heartbeat(now, "a"));
      s.heartbeat(now, "b");
      now += 100;
      s.result(now, "a", "j", tile!, computeTile({ ...JOB, width: 40, height: 4 }, tile!));
      s.result(now, "b", "j", tile!, computeTile({ ...JOB, width: 40, height: 4 }, tile!));
      s.release("a");
      s.release("b");
    }
    const [slow] = assigned(s.heartbeat(now, "slow"));
    const [partner] = assigned(s.heartbeat(now, "c"));
    expect(partner).toBe(slow);
    expect(assigned(s.heartbeat(now + 300, "d"))).not.toEqual([slow]);
    s.release("d");
    expect(assigned(s.heartbeat(now + 301, "d"))).toEqual([slow]);
  });

  it("ignores results that do not fit the tile or name an unknown job", () => {
    const s = scheduler();
    expect(s.result(0, "w1", "j", 0, encodeValues([1, 2, 3]))).toEqual([]);
    expect(s.result(0, "w1", "j", 99, "")).toEqual([]);
    expect(s.result(0, "w1", "nope", 0, computeTile(JOB, 0))).toEqual([]);
    expect(s.commit({ ...result(0), iterations: encodeValues([1]) })).toEqual([]);
  });

  it("applies each committed tile once and reports the finished frame", () => {
    const s = scheduler();
    expect(s.commit({ type: "job", job: JOB })).toEqual([]);
    expect(s.commit(result(0, ["w1", "w2"], ["liar"]))[0]).toMatchObject({ type: "tile-done", tile: 0, rejected: ["liar"], done: 1, total: 2 });
    expect(s.commit(result(0, ["w3", "w4"]))).toEqual([]);
    const events = s.commit(result(1));
    expect(events.map((e) => e.type)).toEqual(["tile-done", "frame-done"]);
    expect(s.results("j")!.get(0)!.workers).toEqual(["w1", "w2"]);
    expect(s.heartbeat(0, "w1")).toEqual([]);
  });
});
