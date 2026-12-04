// Whole-cluster simulations: three coordinators and workers render a frame
// on the simulated transport while workers join and die and the leader crashes.
import { describe, expect, it } from "vitest";
import type { JobSpec } from "../protocol/messages.js";
import { renderFrame, tileCount } from "../jobs/mandelbrot.js";
import { COORDINATORS, simulateRender } from "./simulation.js";

const JOB: JobSpec = {
  id: "frame-1",
  width: 64,
  height: 48,
  tileSize: 16,
  centerX: -0.6,
  centerY: 0,
  pixelSize: 3 / 64,
  maxIterations: 100,
};
const EXPECTED = renderFrame(JOB);

type Render = ReturnType<typeof simulateRender>;

/** Each assign sent to a worker, in order. */
const assigns = (render: Render) =>
  render.workerNetwork.trace.flatMap((event) =>
    event.type === "delivered" && event.message.type === "assign"
      ? [{ at: event.at, worker: event.to, tile: event.message.tile }]
      : [],
  );

const finishedEverywhere = (render: Render) => () =>
  COORDINATORS.every((id) => render.frames.has(id));

/** Workers join mid-job and some die mid-tile, so leases expire and tiles move. */
function churn(seed: number): Render {
  const render = simulateRender(seed);
  render.addWorker("w1", 300);
  render.addWorker("w2", 300);
  render.submit(JOB);
  render.clock.advance(1000);
  const victim = assigns(render).at(-1)!.worker;
  render.killWorker(victim);
  render.addWorker("w3", 300);
  render.clock.advance(1500);
  render.addWorker("w4", 300);
  render.killWorker(victim === "w1" ? "w2" : "w1");
  render.runUntil(finishedEverywhere(render));
  return render;
}

describe("rendering a frame on a simulated cluster", () => {
  it("renders the same frame as a single process", () => {
    const render = simulateRender(1);
    for (const id of ["w1", "w2", "w3"]) render.addWorker(id);
    render.submit(JOB);
    render.runUntil(finishedEverywhere(render));
    for (const id of COORDINATORS) expect(render.frames.get(id)).toEqual(EXPECTED);
    // Every worker took part.
    expect(new Set(assigns(render).map((a) => a.worker))).toEqual(new Set(["w1", "w2", "w3"]));
  });

  it("finishes while workers join and die, giving a dead worker's tile to another", () => {
    const render = churn(2);
    for (const id of COORDINATORS) expect(render.frames.get(id)).toEqual(EXPECTED);
    const workersByTile = new Map<number, Set<string>>();
    for (const { tile, worker } of assigns(render)) workersByTile.set(tile, (workersByTile.get(tile) ?? new Set()).add(worker));
    expect([...workersByTile.values()].some((workers) => workers.size > 1)).toBe(true);
    const latecomers = assigns(render).filter((a) => a.worker === "w3" || a.worker === "w4");
    expect(latecomers.length).toBeGreaterThan(0);
  });

  it("a new leader finishes the job from the committed log after the leader crashes", () => {
    const render = simulateRender(3);
    for (const id of ["w1", "w2", "w3"]) render.addWorker(id, 300);
    render.submit(JOB);
    const results = (id: string) => render.coordinators.get(id)!.scheduler.results(JOB.id)?.size ?? 0;
    render.runUntil(() => COORDINATORS.every((id) => results(id) >= 4));
    const first = render.leader()!;
    const firstTerm = first.status().term;
    expect(results(first.id)).toBeLessThan(tileCount(JOB));
    const survivors = COORDINATORS.filter((id) => id !== first.id);
    const committed = new Set(render.coordinators.get(survivors[0]!)!.scheduler.results(JOB.id)!.keys());
    const crashedAt = render.clock.now();
    render.crash(first.id);

    render.runUntil(() => survivors.every((id) => render.frames.has(id)));
    const second = render.leader()!;
    expect(second.id).not.toBe(first.id);
    expect(second.status().term).toBeGreaterThan(firstTerm);
    for (const id of survivors) expect(render.frames.get(id)).toEqual(EXPECTED);
    // Tiles committed before the crash are not handed out again.
    const reassigned = assigns(render).filter((a) => a.at > crashedAt && committed.has(a.tile));
    expect(reassigned).toEqual([]);

    // The crashed leader comes back and catches up from the log.
    render.restart(first.id);
    render.runUntil(finishedEverywhere(render));
    expect(render.frames.get(first.id)).toEqual(EXPECTED);
  });

  it("replays identically from the same seed", () => {
    const traces = [churn(4), churn(4)].map((render) => JSON.stringify([render.network.trace, render.workerNetwork.trace]));
    expect(traces[0]).toBe(traces[1]);
  });
});
