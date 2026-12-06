// What a node's buttons do, shared by its card and its menu in the network
// view, so both send the same chaos commands. Pure, so it is tested without a
// browser (actions.test.ts).
import type { ChaosCommand } from "../../src/chaos/command.js";
import type { ClusterStatus } from "../../src/chaos/dashboard-messages.js";
import { isolate, type CoordinatorView, type WorkerView } from "./view.js";

/** What Slow sets a worker to, against the cluster's normal 300 ms per tile. */
export const SLOW_MS = 3000;
const NORMAL_MS = 300;

export interface NodeAction {
  label: string;
  command: ChaosCommand;
  disabled: boolean;
}

export const isSlow = (node: WorkerView) => (node.msPerTile ?? 0) >= SLOW_MS;

/** Kill, or Restart once it is down, and Isolate. `status` is undefined while the cluster is not live. */
export function coordinatorActions(node: CoordinatorView, status: ClusterStatus | undefined): NodeAction[] {
  const off = status === undefined;
  const down = node.state === "down" || node.state === "starting";
  const life: NodeAction = node.state === "down"
    ? { label: "Restart", command: { type: "restart", node: node.id }, disabled: off }
    : { label: "Kill", command: { type: "kill", node: node.id }, disabled: off || down };
  return [
    life,
    { label: "Isolate", command: { type: "partition", groups: status ? isolate(status, node.id) : [[node.id]] }, disabled: off || down || node.side !== undefined },
  ];
}

/** Kill, or Restart once it is down, Slow or Restore pace, and Lie or Stop lying. */
export function workerActions(node: WorkerView, live: boolean): NodeAction[] {
  const off = !live;
  const idle = off || node.down || node.starting;
  const slow = isSlow(node);
  const life: NodeAction = node.down
    ? { label: "Restart", command: { type: "restart", node: node.id }, disabled: off }
    : { label: "Kill", command: { type: "kill", node: node.id }, disabled: off || node.starting };
  return [
    life,
    { label: slow ? "Restore pace" : "Slow", command: { type: "slow", worker: node.id, ms: slow ? NORMAL_MS : SLOW_MS }, disabled: idle },
    { label: node.lying ? "Stop lying" : "Lie", command: { type: "lie", worker: node.id, on: !node.lying }, disabled: idle },
  ];
}
