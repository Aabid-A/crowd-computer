// Turns what the bridge sends into what the dashboard draws. Pure, so it is
// tested without a browser (view.test.ts).
import type { ClusterStatus, CoordinatorReport, DashboardMessage, FrameState, WorkerReport } from "../../src/chaos/dashboard-messages.js";

export type Connection = "connecting" | "live" | "lost";

export interface LiveState {
  connection: Connection;
  status: ClusterStatus | undefined;
  frames: FrameState[];
  /** How many heartbeats the leader has heard from each worker since the page opened. */
  beats: Record<string, number>;
  /** Newest first, at most EVENTS_KEPT. */
  events: LogLine[];
  /** For numbering log lines. */
  seen: number;
}

export interface LogLine {
  id: number;
  text: string;
  fault: boolean;
}

export type Action = { type: "open" } | { type: "lost" } | { type: "message"; message: DashboardMessage };

export const EVENTS_KEPT = 8;
/** A heartbeat older than this, in cluster time, is drawn as late. Workers send one every 500 ms. */
export const FRESH_HEARTBEAT_MS = 1000;

export const initialState: LiveState = { connection: "connecting", status: undefined, frames: [], beats: {}, events: [], seen: 0 };

export function reduce(state: LiveState, action: Action): LiveState {
  switch (action.type) {
    case "open":
      return { ...state, connection: "live" };
    case "lost":
      return state.connection === "lost" ? state : log({ ...state, connection: "lost" }, [{ text: "Lost the cluster", fault: true }]);
    case "message": {
      const { message } = action;
      if (message.type === "reply") {
        const { reply } = message;
        return log(state, [reply.ok ? { text: capitalise(reply.did), fault: false } : { text: `Refused: ${reply.error}`, fault: true }]);
      }
      if (message.type !== "status") return state;
      const next = { ...state, connection: "live" as const, status: message.status, frames: message.frames, beats: countBeats(state, message.status) };
      return log(next, changes(state.status, message.status));
    }
  }
}

type Line = Omit<LogLine, "id">;

function log(state: LiveState, lines: Line[]): LiveState {
  if (lines.length === 0) return state;
  const added = lines.map((line, n) => ({ id: state.seen + n + 1, ...line }));
  return { ...state, seen: state.seen + lines.length, events: [...added.reverse(), ...state.events].slice(0, EVENTS_KEPT) };
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A worker's heartbeat age drops when the leader hears a new heartbeat. */
function countBeats(state: LiveState, status: ClusterStatus): Record<string, number> {
  const before = state.status && leaderOf(state.status)?.report.heartbeats;
  const after = leaderOf(status)?.report.heartbeats ?? {};
  const beats = { ...state.beats };
  for (const [worker, ms] of Object.entries(after)) {
    const previous = before?.[worker];
    if (previous === undefined || ms < previous) beats[worker] = (beats[worker] ?? 0) + 1;
  }
  return beats;
}

/** What changed between two status reports, as log lines. */
function changes(before: ClusterStatus | undefined, after: ClusterStatus): Line[] {
  if (!before) return [];
  const lines: Line[] = [];
  const note = (text: string, fault = false) => lines.push({ text, fault });
  const was = leaderOf(before);
  const now = leaderOf(after);
  if (now && (now.id !== was?.id || now.report.term !== was.report.term)) note(`${now.id} is leader in term ${now.report.term}`);
  for (const name of [...after.coordinators, ...after.workers]) {
    if (before.nodes[name] && !after.nodes[name]) note(`${name} went down`, true);
    if (!before.nodes[name] && after.nodes[name]) note(`${name} is up`);
  }
  if (!before.partition && after.partition) note(`Partition: ${after.partition.map((group) => group.join(", ")).join(" | ")}`, true);
  if (before.partition && !after.partition) note("Partition healed");
  const caught = new Set(was?.report.liars ?? []);
  for (const liar of now?.report.liars ?? []) if (!caught.has(liar)) note(`${liar} caught as a liar`, true);
  return lines;
}

/**
 * The coordinator leading in the highest term; a cut-off leader may still
 * think it leads in an older one. Its report names workers as the cluster
 * does, not by the `w<n>` ids it gave their connections.
 */
export function leaderOf(status: ClusterStatus): { id: string; report: CoordinatorReport; names: Map<string, string> } | undefined {
  let best: { id: string; report: CoordinatorReport } | undefined;
  for (const id of status.coordinators) {
    const report = status.nodes[id];
    if (report?.kind === "coordinator" && report.role === "leader" && (!best || report.term > best.report.term)) best = { id, report };
  }
  if (!best) return undefined;
  const names = workerNames(status, best.id, best.report);
  const name = (worker: string) => names.get(worker) ?? worker;
  const { report } = best;
  return {
    id: best.id,
    names,
    report: {
      ...report,
      heartbeats: Object.fromEntries(Object.entries(report.heartbeats).map(([worker, ms]) => [name(worker), ms])),
      leases: report.leases.map((lease) => ({ ...lease, worker: name(lease.worker) })),
      liars: report.liars.map(name),
    },
  };
}

/** Each `w<n>` connection id of a coordinator, by worker name: the two ends of a connection share a TCP port. */
function workerNames(status: ClusterStatus, coordinator: string, report: CoordinatorReport): Map<string, string> {
  const byPort = new Map(Object.entries(report.workerPorts).map(([id, port]) => [port, id]));
  const names = new Map<string, string>();
  for (const name of status.workers) {
    const node = status.nodes[name];
    const id = node?.kind === "worker" ? byPort.get(node.ports[coordinator] ?? -1) : undefined;
    if (id) names.set(id, name);
  }
  return names;
}

export type Banner =
  | { kind: "connecting" }
  | { kind: "lost" }
  | { kind: "empty" }
  | { kind: "partitioned"; groups: string[][] }
  | { kind: "none" };

export interface CoordinatorView {
  id: string;
  /** "down" until the cluster restarts it, "starting" until it first reports. */
  state: "leader" | "follower" | "candidate" | "down" | "starting";
  /** A leader in an older term, cut off from the others. */
  staleLeader: boolean;
  term: number | undefined;
  commitIndex: number | undefined;
  /** Its side of the partition, from 1, or undefined. */
  side: number | undefined;
}

export interface WorkerView {
  id: string;
  down: boolean;
  /** Running, but not reported yet. */
  starting: boolean;
  /** Milliseconds since the leader heard it, in cluster time. */
  heartbeatMs: number | undefined;
  fresh: boolean;
  /** Changes with each heartbeat the leader hears, to restart the pulse. */
  beat: number;
  target: string | undefined;
  /** The tile it holds a lease on. */
  tile: number | undefined;
  msPerTile: number | undefined;
  lying: boolean;
  /** Caught by the leader returning wrong results. */
  caught: boolean;
  computed: number;
  side: number | undefined;
}

export interface TileView {
  index: number;
  state: "verified" | "leased" | "open";
  /** Who verified it, or who holds a lease on it. */
  workers: string[];
  rejected: string[];
}

export interface FrameView {
  job: FrameState["job"];
  columns: number;
  tiles: TileView[];
  verified: number;
  /** Which frame of a zoom this is, from 1, and of how many; 1 of 1 for a lone job. */
  frame: number;
  frames: number;
}

export interface Screen {
  banner: Banner;
  leader: string | undefined;
  term: number | undefined;
  speed: number;
  coordinators: CoordinatorView[];
  workers: WorkerView[];
  frame: FrameView | undefined;
  /** A zoom still rendering, if any; the cluster takes one at a time. */
  zoomRendering: string | undefined;
}

export function screen(state: LiveState): Screen {
  const { status } = state;
  if (!status) {
    const kind = state.connection === "lost" ? "lost" : "connecting";
    return { banner: { kind }, leader: undefined, term: undefined, speed: 1, coordinators: [], workers: [], frame: undefined, zoomRendering: undefined };
  }
  const leader = leaderOf(status);
  const side = (name: string) => {
    const index = status.partition?.findIndex((group) => group.includes(name)) ?? -1;
    return index >= 0 ? index + 1 : undefined;
  };
  const coordinators = status.coordinators.map((id): CoordinatorView => {
    const report = status.nodes[id];
    if (report?.kind !== "coordinator") return { id, state: status.down.includes(id) ? "down" : "starting", staleLeader: false, term: undefined, commitIndex: undefined, side: side(id) };
    return { id, state: report.role, staleLeader: report.role === "leader" && id !== leader?.id, term: report.term, commitIndex: report.commitIndex, side: side(id) };
  });
  const leases = leader?.report.leases ?? [];
  const workers = status.workers.map((id): WorkerView => {
    const report = status.nodes[id] as WorkerReport | undefined;
    const heartbeatMs = leader?.report.heartbeats[id];
    return {
      id,
      down: status.down.includes(id),
      starting: report === undefined && !status.down.includes(id),
      heartbeatMs,
      fresh: heartbeatMs !== undefined && heartbeatMs < FRESH_HEARTBEAT_MS,
      beat: state.beats[id] ?? 0,
      target: report?.target,
      tile: leases.find((lease) => lease.worker === id)?.tile,
      msPerTile: report?.msPerTile,
      lying: report?.lying ?? false,
      caught: leader?.report.liars.includes(id) ?? false,
      computed: report?.computed ?? 0,
      side: side(id),
    };
  });
  const frame = frameView(currentFrame(state.frames), leases, (worker) => leader?.names.get(worker) ?? worker);
  const banner: Banner = state.connection === "lost"
    ? { kind: "lost" }
    : status.partition
      ? { kind: "partitioned", groups: status.partition }
      : frame
        ? { kind: "none" }
        : { kind: "empty" };
  const zoomRendering = state.frames.find((f) => f.sequence && Object.keys(f.tiles).length < tileTotal(f.job))?.sequence?.name;
  return { banner, leader: leader?.id, term: leader?.report.term, speed: status.speed, coordinators, workers, frame, zoomRendering };
}

/**
 * The frame to draw: of the newest zoom (or else the newest job), the first
 * frame still rendering, or its last frame once all are done.
 */
export function currentFrame(frames: readonly FrameState[]): FrameState | undefined {
  const newest = frames.at(-1);
  if (!newest) return undefined;
  const name = newest.sequence?.name;
  const group = name === undefined ? [newest] : frames.filter((frame) => frame.sequence?.name === name);
  return group.find((frame) => Object.keys(frame.tiles).length < tileTotal(frame.job)) ?? group.at(-1);
}

const tileTotal = (job: FrameState["job"]) => Math.ceil(job.width / job.tileSize) * Math.ceil(job.height / job.tileSize);

function frameView(frame: FrameState | undefined, leases: CoordinatorReport["leases"], name: (worker: string) => string): FrameView | undefined {
  if (!frame) return undefined;
  const { job } = frame;
  const columns = Math.ceil(job.width / job.tileSize);
  const count = columns * Math.ceil(job.height / job.tileSize);
  const tiles = Array.from({ length: count }, (_, index): TileView => {
    const done = frame.tiles[index];
    if (done) return { index, state: "verified", workers: done.workers.map(name), rejected: done.rejected.map(name) };
    const holders = leases.filter((lease) => lease.job === job.id && lease.tile === index).map((lease) => lease.worker);
    return { index, state: holders.length > 0 ? "leased" : "open", workers: holders, rejected: [] };
  });
  const { frame: number, frames } = frame.sequence ?? { frame: 1, frames: 1 };
  return { job, columns, tiles, verified: tiles.filter((tile) => tile.state === "verified").length, frame: number, frames };
}

/** The partition that cuts `node` off from every other node. */
export function isolate(status: ClusterStatus, node: string): string[][] {
  const others = [...status.coordinators, ...status.workers].filter((name) => name !== node && status.nodes[name]);
  return [[node], others];
}

/** A worker's tint slot, stable for the run: its place in the cluster's worker list. */
export function workerSlot(workers: readonly string[], worker: string): number {
  return Math.max(0, workers.indexOf(worker));
}
