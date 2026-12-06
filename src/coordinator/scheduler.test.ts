import { describe, expect, it } from "vitest";
import type { JobSpec } from "../protocol/messages.js";
import { computeTile } from "../jobs/mandelbrot.js";
import { seededRandom } from "../transport/random.js";
import { Scheduler, type SchedulerAction } from "./scheduler.js";

const JOB: JobSpec = { id: "j", width: 8, height: 4, tileSize: 4, centerX: 0, centerY: 0, pixelSize: 0.5, maxIterations: 20 };

const scheduler = () => {
  const s = new Scheduler({ random: seededRandom(1), leaseMs: 1000 });
  s.commit({ type: "job", job: JOB });
  return s;
};
const assigned = (actions: SchedulerAction[]) => actions.flatMap((a) => (a.type === "assign" ? [a.tile] : []));
const result = (tile: number, worker = "w1") =>
  ({ type: "tile-result", job: "j", tile, worker, iterations: computeTile(JOB, tile) }) as const;

describe("scheduler", () => {
  it("leases each tile to one worker at a time, one tile per worker", () => {
    const s = scheduler();
    const first = assigned(s.heartbeat(0, "w1"));
    expect(first).toHaveLength(1);
    expect(s.heartbeat(100, "w1")).toEqual([]);
    const second = assigned(s.heartbeat(100, "w2"));
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe(first[0]);
    expect(s.heartbeat(100, "w3")).toEqual([]);
  });

  it("gives a tile to another worker when its lease expires or its worker leaves", () => {
    const s = scheduler();
    const [tile] = assigned(s.heartbeat(0, "w1"));
    expect(s.deadline).toBe(1000);
    s.heartbeat(0, "w2");
    expect(assigned(s.heartbeat(1000, "w3"))).toEqual([tile]);
    s.release("w3");
    expect(assigned(s.heartbeat(1000, "w4"))).toEqual([tile]);
  });

  it("proposes a result once and lets the worker take another tile", () => {
    const s = scheduler();
    const [tile] = assigned(s.heartbeat(0, "w1"));
    const actions = s.result(10, "w1", "j", tile!, computeTile(JOB, tile!));
    expect(actions[0]).toEqual({ type: "propose", command: result(tile!) });
    expect(assigned(actions)).toHaveLength(1);
    expect(s.result(20, "w2", "j", tile!, computeTile(JOB, tile!))).toEqual([]);
  });

  it("accepts a result only from the worker holding the tile's live lease", () => {
    const s = scheduler();
    const [tile] = assigned(s.heartbeat(0, "honest"));
    expect(s.result(1, "attacker", "j", tile!, computeTile(JOB, tile!))).toEqual([]);
    const unleased = tile === 0 ? 1 : 0;
    expect(s.result(1, "stranger", "j", unleased, computeTile(JOB, unleased))).toEqual([]);
    expect(s.result(1000, "honest", "j", tile!, computeTile(JOB, tile!))).toEqual([]);
  });

  it("ignores results that do not fit the tile or name an unknown job", () => {
    const s = scheduler();
    expect(s.result(0, "w1", "j", 0, [1, 2, 3])).toEqual([]);
    expect(s.result(0, "w1", "j", 99, [])).toEqual([]);
    expect(s.result(0, "w1", "nope", 0, computeTile(JOB, 0))).toEqual([]);
    expect(s.commit({ ...result(0), iterations: [1] })).toEqual([]);
  });

  it("applies each committed tile once and reports the finished frame", () => {
    const s = scheduler();
    expect(s.commit({ type: "job", job: JOB })).toEqual([]);
    expect(s.commit(result(0))[0]).toMatchObject({ type: "tile-done", tile: 0, done: 1, total: 2 });
    expect(s.commit(result(0, "w2"))).toEqual([]);
    const events = s.commit(result(1));
    expect(events.map((e) => e.type)).toEqual(["tile-done", "frame-done"]);
    expect(s.results("j")!.get(0)!.worker).toBe("w1");
    expect(s.heartbeat(0, "w1")).toEqual([]);
  });
});
