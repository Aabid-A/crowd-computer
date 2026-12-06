// What the dashboard bridge (src/chaos/dashboard.ts) sends the dashboard, and
// what each node started by scripts/cluster.ts reports. Types only, so the
// dashboard in the browser can import them.
import type { JobSpec } from "../protocol/messages.js";
import type { MessageEvent } from "./message-feed.js";

export interface CoordinatorReport {
  kind: "coordinator";
  pid: number;
  role: "follower" | "candidate" | "leader";
  term: number;
  leaderId: string | null;
  commitIndex: number;
  /** Milliseconds since this coordinator last heard each worker, in cluster time. */
  heartbeats: Record<string, number>;
  /** Tiles leased to workers, with how long each lease has been held. */
  leases: { job: string; tile: number; worker: string; ms: number }[];
  /** Workers caught returning wrong results. */
  liars: string[];
  /** Tiles committed and in total, by job. */
  jobs: Record<string, { done: number; total: number }>;
  /** Each connected worker's TCP port, by the `w<n>` id this coordinator gave its connection. */
  workerPorts: Record<string, number>;
}

export interface WorkerReport {
  kind: "worker";
  pid: number;
  /** The coordinator the worker sends heartbeats to. */
  target: string;
  msPerTile: number;
  lying: boolean;
  /** Tiles computed since the worker started. */
  computed: number;
  /** Its TCP port on its connection to each coordinator, to match it to a coordinator's `w<n>`. */
  ports: Record<string, number>;
}

export type NodeReport = CoordinatorReport | WorkerReport;

/** The reply to `{"type":"status"}`, and what the dashboard draws. */
export interface ClusterStatus {
  /** The partition in force, or null. */
  partition: string[][] | null;
  /** How fast the cluster's clocks run; 1 is real time. */
  speed: number;
  /** Every coordinator the cluster runs, running or not. */
  coordinators: string[];
  /** Every worker the cluster started, running or not. */
  workers: string[];
  /** Nodes whose process is gone; a coordinator is restarted after a moment. */
  down: string[];
  /** The latest report of each running node. */
  nodes: Record<string, NodeReport>;
}

/** A job's committed tiles: which workers' results agreed, and which disagreed. */
export interface FrameState {
  job: JobSpec;
  /** For a frame of a zoom the cluster submitted: which one, from 1, of how many. */
  sequence?: { name: string; frame: number; frames: number };
  tiles: Record<number, { workers: string[]; rejected: string[] }>;
}

export type ReplyBody = { ok: true; did: string; status?: unknown } | { ok: false; error: string };

/** From the bridge to the dashboard. */
export type DashboardMessage =
  | { type: "status"; status: ClusterStatus; frames: FrameState[] }
  /** A committed tile's values text (docs/PROTOCOL.md), sent once per connection. */
  | { type: "tile"; job: string; tile: number; iterations: string }
  | { type: "reply"; id: number; reply: ReplyBody }
  /** Messages nodes sent since the last of these, for the network view; see src/chaos/message-feed.ts. */
  | { type: "messages"; events: MessageEvent[] };

/** From the dashboard to the bridge: a chaos command, as for the control socket. */
export interface DashboardRequest {
  id: number;
  command: unknown;
}
