// One simulation per failure the cluster survives: lying workers, a straggler,
// and partitions of coordinators and of workers. Each run has a fixed seed and
// must finish the frame exactly as a single process renders it.
import { describe, expect, it } from "vitest";
import type { JobSpec } from "../protocol/messages.js";
import { renderFrame } from "../jobs/mandelbrot.js";
import { lyingCompute } from "../chaos/lie.js";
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

const finishedEverywhere = (render: Render) => () => COORDINATORS.every((id) => render.frames.has(id));

/** Each assign sent to a worker, in order. */
const assigns = (render: Render) =>
  render.workerNetwork.trace.flatMap((event) =>
    event.type === "delivered" && event.message.type === "assign"
      ? [{ at: event.at, worker: event.to, tile: event.message.tile }]
      : [],
  );

/** The committed tile results on coordinator `id`. */
const committed = (render: Render, id = "a") => [...(render.coordinators.get(id)!.scheduler.results(JOB.id)?.values() ?? [])];

function withLiars(seed: number, liars: string[]): Render {
  const render = simulateRender(seed);
  for (const id of ["h1", "h2", "h3", "h4"]) render.addWorker(id);
  liars.forEach((id, n) => render.addWorker(id, 200, lyingCompute(n + 1)));
  render.submit(JOB);
  render.runUntil(finishedEverywhere(render));
  return render;
}

describe("a frame survives", () => {
  it.each([[["liar"]], [["liar1", "liar2"]]])("lying workers %j: wrong results are caught and the liars named", (liars) => {
    const render = withLiars(11, liars);
    for (const id of COORDINATORS) expect(render.frames.get(id)).toEqual(EXPECTED);
    const results = committed(render);
    // Every tile was checked by two workers, and no liar vouched for one.
    for (const result of results) {
      expect(new Set(result.workers).size).toBeGreaterThanOrEqual(2);
      for (const liar of liars) expect(result.workers).not.toContain(liar);
    }
    expect(new Set(results.flatMap((result) => result.rejected))).toEqual(new Set(liars));
  });

  it("a straggler: its tiles go to another worker before its lease runs out", () => {
    const render = simulateRender(12);
    for (const id of ["w1", "w2", "w3"]) render.addWorker(id);
    render.addWorker("slow", 2500);
    render.submit(JOB);
    const submittedAt = render.clock.now();
    render.runUntil(finishedEverywhere(render), 8000);
    for (const id of COORDINATORS) expect(render.frames.get(id)).toEqual(EXPECTED);
    expect(render.clock.now() - submittedAt).toBeLessThan(8000);
    const slowTiles = assigns(render).filter((a) => a.worker === "slow");
    expect(slowTiles.length).toBeGreaterThan(0);
    // Each tile the straggler held was finished without it.
    for (const { tile } of slowTiles) {
      expect(committed(render).find((result) => result.tile === tile)!.workers).not.toContain("slow");
    }
  });

  it("a coordinator partition mid-job: the leader is cut off and the majority finishes", () => {
    const render = simulateRender(13);
    for (const id of ["w1", "w2", "w3"]) render.addWorker(id, 300);
    render.submit(JOB);
    render.runUntil(() => committed(render).length >= 3);
    const cutOff = render.leader()!.id;
    const majority = COORDINATORS.filter((id) => id !== cutOff);
    render.network.partition([cutOff], majority);
    render.runUntil(() => majority.every((id) => render.frames.has(id)));
    for (const id of majority) expect(render.frames.get(id)).toEqual(EXPECTED);
    render.network.heal();
    render.runUntil(finishedEverywhere(render));
    expect(render.frames.get(cutOff)).toEqual(EXPECTED);
  });

  it("a worker partition mid-job: workers cut off from the leader leave the job to the rest", () => {
    const render = simulateRender(14);
    for (const id of ["w1", "w2", "w3", "w4"]) render.addWorker(id, 300);
    render.submit(JOB);
    render.runUntil(() => committed(render).length >= 3);
    // w1 and w2 reach no coordinator; w3 and w4 reach them all.
    render.workerNetwork.partition(["w1", "w2"], [...COORDINATORS, "w3", "w4"]);
    render.runUntil(finishedEverywhere(render));
    for (const id of COORDINATORS) expect(render.frames.get(id)).toEqual(EXPECTED);
  });

  it("replays a run with a liar identically from the same seed", () => {
    const run = () => {
      const render = withLiars(15, ["liar"]);
      return JSON.stringify([render.network.trace, render.workerNetwork.trace]);
    };
    expect(run()).toBe(run());
  });
});
