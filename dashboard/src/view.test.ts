import { describe, expect, it } from "vitest";
import type { ClusterStatus, CoordinatorReport, DashboardMessage, FrameState, WorkerReport } from "../../src/chaos/dashboard-messages.js";
import { currentFrame, initialState, isolate, reduce, screen, workerSlot, type LiveState } from "./view.js";

const coordinator = (role: CoordinatorReport["role"], term: number, extra: Partial<CoordinatorReport> = {}): CoordinatorReport => ({
  kind: "coordinator", pid: 1, role, term, leaderId: null, commitIndex: 3, heartbeats: {}, leases: [], liars: [], jobs: {}, workerPorts: {}, ...extra,
});
const worker = (extra: Partial<WorkerReport> = {}): WorkerReport => ({ kind: "worker", pid: 2, target: "a", msPerTile: 300, lying: false, computed: 0, ports: {}, ...extra });
const job = { id: "j", width: 64, height: 32, tileSize: 32, centerX: 0, centerY: 0, pixelSize: 1, maxIterations: 9 };
const status = (nodes: ClusterStatus["nodes"], extra: Partial<ClusterStatus> = {}): ClusterStatus => ({
  partition: null, speed: 1, coordinators: ["a", "b", "c"], workers: ["w1", "w2"], down: [], nodes, ...extra,
});
const steady = status({
  a: coordinator("leader", 2, { heartbeats: { w1: 100, w2: 1500 }, leases: [{ job: "j", tile: 1, worker: "w1", ms: 50 }] }),
  b: coordinator("follower", 2),
  c: coordinator("follower", 2),
  w1: worker(),
  w2: worker({ lying: true }),
});
const frames: FrameState[] = [{ job, tiles: { 0: { workers: ["w1", "w2"], rejected: [] } } }];
const message = (m: DashboardMessage) => ({ type: "message" as const, message: m });
const after = (...statuses: ClusterStatus[]): LiveState =>
  statuses.reduce((state, s) => reduce(state, message({ type: "status", status: s, frames })), reduce(initialState, { type: "open" }));

describe("dashboard view", () => {
  it("shows connecting, then lost with nothing drawn", () => {
    expect(screen(initialState).banner).toEqual({ kind: "connecting" });
    const lost = reduce(initialState, { type: "lost" });
    expect(screen(lost).banner).toEqual({ kind: "lost" });
    expect(lost.events[0]).toMatchObject({ text: "Lost the cluster", fault: true });
  });

  it("draws the leader, heartbeats, leases and verified tiles", () => {
    const view = screen(after(steady));
    expect(view.banner).toEqual({ kind: "none" });
    expect(view.leader).toBe("a");
    expect(view.coordinators.map((c) => c.state)).toEqual(["leader", "follower", "follower"]);
    expect(view.workers[0]).toMatchObject({ id: "w1", fresh: true, heartbeatMs: 100, tile: 1, down: false });
    expect(view.workers[1]).toMatchObject({ id: "w2", fresh: false, lying: true, caught: false });
    expect(view.frame?.tiles.map((t) => t.state)).toEqual(["verified", "leased"]);
    expect(view.frame?.verified).toBe(1);
  });

  it("names workers by process, matching the leader's connection ids by TCP port", () => {
    const named = status({
      a: coordinator("leader", 2, { heartbeats: { w7: 120 }, leases: [{ job: "j", tile: 1, worker: "w7", ms: 5 }], liars: ["w8"], workerPorts: { w7: 50001, w8: 50002 } }),
      w1: worker({ ports: { a: 50001, b: 50003 } }),
      w2: worker({ ports: { a: 50002 } }),
    });
    const s = reduce(reduce(initialState, { type: "open" }), message({ type: "status", status: named, frames: [{ job, tiles: { 0: { workers: ["w7", "w9"], rejected: ["w8"] } } }] }));
    const view = screen(s);
    expect(view.workers[0]).toMatchObject({ id: "w1", heartbeatMs: 120, tile: 1, caught: false });
    expect(view.workers[1]).toMatchObject({ id: "w2", caught: true });
    expect(view.frame?.tiles[0]).toMatchObject({ workers: ["w1", "w9"], rejected: ["w2"] });
  });

  it("says the cluster has no job yet", () => {
    const state = reduce(reduce(initialState, { type: "open" }), message({ type: "status", status: steady, frames: [] }));
    expect(screen(state).banner).toEqual({ kind: "empty" });
  });

  it("counts a heartbeat each time its age drops", () => {
    const later = status({ ...steady.nodes, a: coordinator("leader", 2, { heartbeats: { w1: 400, w2: 50 } }) });
    expect(after(steady, later).beats).toEqual({ w1: 1, w2: 2 });
  });

  it("logs a killed leader and the new leader", () => {
    const killed = status({ b: coordinator("leader", 3), c: coordinator("follower", 3), w1: worker() }, { down: ["a"] });
    const state = after(steady, killed);
    const view = screen(state);
    expect(view.coordinators[0]).toMatchObject({ id: "a", state: "down" });
    // w2 runs but has not reported since the page opened.
    expect(view.workers[1]).toMatchObject({ id: "w2", down: false, starting: true });
    expect(view.leader).toBe("b");
    expect(state.events.map((e) => e.text)).toEqual(["w2 went down", "a went down", "b is leader in term 3"]);
  });

  it("marks the sides of a partition and a cut-off leader", () => {
    const split = status(
      { a: coordinator("leader", 2), b: coordinator("leader", 3), c: coordinator("follower", 3), w1: worker(), w2: worker() },
      { partition: [["a"], ["b", "c", "w1", "w2"]] },
    );
    const view = screen(after(steady, split));
    expect(view.banner).toEqual({ kind: "partitioned", groups: [["a"], ["b", "c", "w1", "w2"]] });
    expect(view.leader).toBe("b");
    expect(view.coordinators[0]).toMatchObject({ staleLeader: true, side: 1 });
    expect(view.workers[0]?.side).toBe(2);
    expect(isolate(steady, "a")).toEqual([["a"], ["b", "c", "w1", "w2"]]);
  });

  it("logs a caught liar and command replies", () => {
    const caught = status({ ...steady.nodes, a: coordinator("leader", 2, { liars: ["w2"] }) }, { speed: 0.25 });
    let state = after(steady, caught);
    expect(screen(state).workers[1]?.caught).toBe(true);
    expect(screen(state).speed).toBe(0.25);
    state = reduce(state, message({ type: "reply", id: 1, reply: { ok: false, error: "no such node" } }));
    expect(state.events.map((e) => e.text)).toEqual(["Refused: no such node", "w2 caught as a liar"]);
  });

  it("draws the newest zoom's first unfinished frame, with its frame counter", () => {
    const zoom = (frame: number, done: number): FrameState => ({
      job: { ...job, id: `z-${frame}` },
      tiles: Object.fromEntries(Array.from({ length: done }, (_, tile) => [tile, { workers: ["w1", "w2"], rejected: [] }])),
      sequence: { name: "z", frame, frames: 3 },
    });
    expect(currentFrame([])).toBeUndefined();
    expect(currentFrame([frames[0]!, zoom(1, 2), zoom(2, 1), zoom(3, 0)])?.job.id).toBe("z-2");
    expect(currentFrame([frames[0]!, zoom(1, 2), zoom(2, 2), zoom(3, 2)])?.job.id).toBe("z-3");
    const state = reduce(after(steady), message({ type: "status", status: steady, frames: [frames[0]!, zoom(1, 2), zoom(2, 0), zoom(3, 0)] }));
    expect(screen(state).frame).toMatchObject({ frame: 2, frames: 3, verified: 0 });
    expect(screen(after(steady)).frame).toMatchObject({ frame: 1, frames: 1 });
    // One zoom at a time: New job waits while one renders.
    expect(screen(state).zoomRendering).toBe("z");
    const finished = reduce(after(steady), message({ type: "status", status: steady, frames: [zoom(1, 2), zoom(2, 2), zoom(3, 2)] }));
    expect(screen(finished).zoomRendering).toBeUndefined();
  });

  it("gives each worker a stable tint slot", () => {
    expect(workerSlot(["worker-1", "worker-2"], "worker-2")).toBe(1);
    expect(workerSlot(["worker-1"], "unknown")).toBe(0);
  });
});
