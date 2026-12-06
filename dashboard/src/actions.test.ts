import { describe, expect, it } from "vitest";
import type { ClusterStatus } from "../../src/chaos/dashboard-messages.js";
import { coordinatorActions, SLOW_MS, workerActions } from "./actions.js";
import type { CoordinatorView, WorkerView } from "./view.js";

const coordinator = (extra: Partial<CoordinatorView> = {}): CoordinatorView => ({ id: "a", state: "follower", staleLeader: false, term: 2, commitIndex: 3, side: undefined, ...extra });
const worker = (extra: Partial<WorkerView> = {}): WorkerView => ({
  id: "worker-1", down: false, starting: false, heartbeatMs: 10, fresh: true, beat: 1, target: "a", tile: undefined, msPerTile: 300, lying: false, caught: false, computed: 0, side: undefined, ...extra,
});
const status: ClusterStatus = { partition: null, speed: 1, coordinators: ["a", "b"], workers: ["worker-1"], down: [], nodes: { a: {} as never, b: {} as never, "worker-1": {} as never } };
const labels = (actions: { label: string; disabled: boolean }[]) => actions.map((a) => `${a.label}${a.disabled ? " (off)" : ""}`);

describe("node actions", () => {
  it("gives a coordinator Kill and Isolate, or Restart once it is down", () => {
    const actions = coordinatorActions(coordinator(), status);
    expect(labels(actions)).toEqual(["Kill", "Isolate"]);
    expect(actions.map((a) => a.command)).toEqual([{ type: "kill", node: "a" }, { type: "partition", groups: [["a"], ["b", "worker-1"]] }]);
    expect(labels(coordinatorActions(coordinator({ state: "down" }), status))).toEqual(["Restart", "Isolate (off)"]);
    expect(labels(coordinatorActions(coordinator({ side: 1 }), status))).toEqual(["Kill", "Isolate (off)"]);
    expect(labels(coordinatorActions(coordinator(), undefined))).toEqual(["Kill (off)", "Isolate (off)"]);
  });

  it("gives a worker Kill, Slow and Lie, each turning into its undo", () => {
    expect(labels(workerActions(worker(), true))).toEqual(["Kill", "Slow", "Lie"]);
    const turned = workerActions(worker({ msPerTile: SLOW_MS, lying: true }), true);
    expect(labels(turned)).toEqual(["Kill", "Restore pace", "Stop lying"]);
    expect(turned.map((a) => a.command)).toEqual([
      { type: "kill", node: "worker-1" },
      { type: "slow", worker: "worker-1", ms: 300 },
      { type: "lie", worker: "worker-1", on: false },
    ]);
    expect(labels(workerActions(worker({ down: true }), true))).toEqual(["Restart", "Slow (off)", "Lie (off)"]);
    expect(labels(workerActions(worker(), false))).toEqual(["Kill (off)", "Slow (off)", "Lie (off)"]);
  });
});
