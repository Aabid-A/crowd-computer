// Starts three coordinators and three workers as separate processes on
// localhost, and renders one frame:
//   npx tsx scripts/cluster.ts        (or npm run cluster)
// Each coordinator saves its state under .data/, and the finished frame is
// written to .data/frames/<job id>.png. Kill a coordinator with `kill <pid>`
// and this script starts it again two seconds later from its saved state.
// Kill workers, or start more with `npm run worker`, at any time. Ctrl-C stops all.
// `npm run chaos -- <command>` kills, restarts, slows, makes lie and
// partitions the nodes this script started, adds workers and submits a zoom,
// through a control socket at .data/control.sock that only this user can open
// (src/chaos/control.ts). A node killed that way stays down until restarted.
// It also serves the dashboard on http://127.0.0.1:4300 and prints the URL to
// open, which holds a fresh secret for this run (src/chaos/dashboard.ts).
// CLUSTER_PORT_BASE and CLUSTER_DATA_DIR move it all (scripts/addresses.ts).
// With an id argument (a, b or c) it runs just that coordinator, which needs
// the cluster's token in CLUSTER_TOKEN.
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { PartitionFilter, type ChaosCommand } from "../src/chaos/command.js";
import { kindOf, MessageFeed, parseMessageEvents } from "../src/chaos/message-feed.js";
import { serveControl, type ControlReply } from "../src/chaos/control.js";
import { serveDashboard } from "../src/chaos/dashboard.js";
import { NodeReports } from "../src/chaos/reports.js";
import { NodeSlots } from "../src/chaos/slots.js";
import type { ClusterStatus, CoordinatorReport, FrameState, NodeReport } from "../src/chaos/dashboard-messages.js";
import { writePng } from "../src/coordinator/frame-image.js";
import { startCoordinator, systemClock } from "../src/coordinator/node.js";
import { assembleFrame, shade, tileCount } from "../src/jobs/mandelbrot.js";
import { unfinishedZoom, zoomFrame, zoomSequence } from "../src/jobs/zoom.js";
import type { JobSpec } from "../src/protocol/messages.js";
import { applySpeed, SPEED_VARIABLE, speedChange, startingSpeed, type SpeedChange } from "../src/chaos/speed.js";
import { ScaledClock } from "../src/transport/clock.js";
import { ADDRESSES, CONTROL_SOCKET, DASHBOARD_PORT, DATA_DIR, STATUS_EVERY_MS, WORKER_ADDRESSES } from "./addresses.js";

const DASHBOARD_DIR = fileURLToPath(new URL("../dashboard/dist/", import.meta.url));
const RESTART_AFTER_MS = 2000;
const WORKERS = 3;
/** The most workers "add-worker" grows the cluster to. */
const MAX_WORKERS = 12;
/** How often nodes and the supervisor pass on message events: often enough that dots leave close to when messages do. */
const MESSAGES_EVERY_MS = 50;
/** Slows each worker down so there is time to kill things mid-frame. */
const WORKER_MS_PER_TILE = 300;
/** 64 tiles of 32x32, in smooth counts; each tile result is about 3 KB in the log. */
const JOB: JobSpec = {
  id: "mandelbrot-2",
  width: 256,
  height: 256,
  tileSize: 32,
  centerX: -0.6,
  centerY: 0,
  pixelSize: 2.6 / 256,
  maxIterations: 255,
  smooth: true,
};
/** Carries the per-run secret from this script to its coordinators. Never written anywhere. */
const TOKEN_VARIABLE = "CLUSTER_TOKEN";
const id = process.argv[2];
if (id) runCoordinator(id);
else runCluster();

function runCoordinator(id: string): void {
  const log = (line: string) => console.log(`[${id}] ${line}`);
  const token = process.env[TOKEN_VARIABLE];
  if (!token) {
    console.error(`[${id}] ${TOKEN_VARIABLE} is not set; start coordinators with scripts/cluster.ts`);
    process.exit(1);
  }
  const partition = new PartitionFilter();
  // Every timer and timestamp of this coordinator runs on it, so the speed command slows it down whole.
  const clock = new ScaledClock(systemClock, startingSpeed(process.env));
  /** Tiles committed and in total, by job. */
  const progress = new Map<string, { done: number; total: number }>();
  /** Jobs the cluster asked for besides JOB, submitted again by each new leader. */
  const jobs: JobSpec[] = [];
  const submit = () => {
    if (coordinator.status().role !== "leader") return;
    // Submitting again is safe: a job id already in the log is skipped.
    for (const job of [JOB, ...jobs]) coordinator.accept({ type: "job", job });
  };
  const feed = new MessageFeed();
  const coordinator = startCoordinator({
    id,
    reaches: partition.reaches,
    clock,
    addresses: ADDRESSES,
    workerAddress: WORKER_ADDRESSES[id as keyof typeof WORKER_ADDRESSES],
    dataDir: DATA_DIR,
    token,
    onListenError: (address, error) => {
      console.error(`[${id}] cannot listen on ${address}: ${error.message}`);
      process.exit(1);
    },
    onChange: ({ role, term, leaderId }) => {
      log(`${role} in term ${term}${role === "follower" && leaderId ? `, leader ${leaderId}` : ""}`);
      if (role === "leader") submit();
    },
    onSend: (to, message) => {
      const kind = kindOf(message);
      if (kind) feed.add(kind, id, to);
    },
    onJob: (event) => {
      if (event.type === "job-added") {
        progress.set(event.job.id, { done: 0, total: tileCount(event.job) });
        log(`job ${event.job.id}: ${event.job.width}x${event.job.height} frame`);
        process.send?.({ job: event.job });
      }
      if (event.type === "tile-done") {
        progress.set(event.job.id, { done: event.done, total: event.total });
        const { job, tile, workers, rejected } = event;
        const iterations = coordinator.scheduler.results(job.id)?.get(tile)?.iterations;
        process.send?.({ tile: { job: job.id, tile, workers, rejected, iterations } });
      }
      if (event.type === "tile-done" && coordinator.status().role === "leader") {
        log(`tile ${event.tile} verified by ${event.workers.join(", ")}${event.rejected.length ? `, rejected ${event.rejected.join(", ")}` : ""} (${event.done}/${event.total})`);
      }
      if (event.type === "frame-done") {
        const { job, results } = event;
        const path = join(DATA_DIR, "frames", `${job.id}.png`);
        writePng(path, job.width, job.height, shade(job, assembleFrame(job, (tile) => results.get(tile)!.iterations)));
        log(`frame ${job.id} finished, written to ${path}`);
      }
    },
  });
  const { term, log: entries } = coordinator.status();
  log(`pid ${process.pid} started from saved state: term ${term}, ${entries.length} log entries`);
  process.on("message", (message: { chaos?: ChaosCommand; speed?: SpeedChange; jobs?: JobSpec[] }) => {
    if (message.speed) return applySpeed(clock, message.speed);
    if (message.jobs) {
      for (const job of message.jobs) if (!jobs.some((known) => known.id === job.id)) jobs.push(job);
      return submit();
    }
    const command = message.chaos;
    if (command?.type === "partition") partition.set(command.groups);
    else if (command?.type === "heal") partition.heal();
    else return;
    log(`chaos: ${command.type} applied`);
  });
  const reporting = setInterval(() => {
    const { role, term, leaderId, commitIndex } = coordinator.status();
    const now = clock.now();
    const heartbeats = Object.fromEntries([...coordinator.membership.lastHeard].map(([worker, at]) => [worker, now - at]));
    const leases = coordinator.scheduler.leases.map(({ job, tile, worker, startedAt }) => ({ job, tile, worker, ms: now - startedAt }));
    const jobs = Object.fromEntries(progress);
    const status: CoordinatorReport = { kind: "coordinator", pid: process.pid, role, term, leaderId, commitIndex, heartbeats, leases, liars: coordinator.scheduler.liars, jobs, workerPorts: coordinator.workerPorts() };
    process.send?.({ status });
  }, STATUS_EVERY_MS);
  const passing = setInterval(() => {
    const events = feed.drain();
    if (events.length && process.connected) process.send?.({ messages: events });
  }, MESSAGES_EVERY_MS);
  // Stop with the cluster script, so no coordinator outlives it.
  process.on("disconnect", () => {
    clearInterval(reporting);
    clearInterval(passing);
    void coordinator.stop().then(() => process.exit(0));
  });
}

function runCluster(): void {
  const isWorker = (name: string) => !Object.hasOwn(ADDRESSES, name);
  /** Each node's latest report, for `chaos status`. */
  const statuses = new NodeReports<ChildProcess, NodeReport>();
  /** The partition in force, sent again to a restarted coordinator. */
  let partition: Extract<ChaosCommand, { type: "partition" }> | undefined;
  /** How fast the cluster runs, sent again to a restarted coordinator. */
  let speed: Extract<ChaosCommand, { type: "speed" }> = { type: "speed", scale: 1 };
  /** Each job's committed tiles, from the coordinators' commits, for the dashboard. */
  const frames = new Map<string, FrameState & { iterations: Map<number, string> }>();
  type TileReport = { job: string; tile: number; workers: string[]; rejected: string[]; iterations?: string };
  /** Zoom jobs submitted from this run, sent to every coordinator. */
  const zoomJobs: JobSpec[] = [];
  const feed = new MessageFeed();
  let stopping = false;
  const watch = (name: string, child: ChildProcess) => {
    child.on("message", (message: { status?: NodeReport; job?: JobSpec; tile?: TileReport; messages?: unknown }) => {
      if (message.status !== undefined) statuses.set(name, child, message.status);
      if (message.messages !== undefined) feed.merge(parseMessageEvents(message.messages));
      if (message.job && !frames.has(message.job.id)) frames.set(message.job.id, { job: message.job, tiles: {}, iterations: new Map() });
      const tile = message.tile;
      const frame = tile && frames.get(tile.job);
      // Every coordinator commits the same results, so the first report of a tile is enough.
      if (tile && frame && tile.iterations && !frame.iterations.has(tile.tile)) {
        frame.tiles[tile.tile] = { workers: tile.workers, rejected: tile.rejected };
        frame.iterations.set(tile.tile, tile.iterations);
      }
    });
    child.on("exit", () => statuses.exited(name, child));
    if (partition) child.send({ chaos: partition });
    if (zoomJobs.length && !isWorker(name)) child.send({ jobs: zoomJobs });
  };
  /** Each node's running process, by name. */
  const running = () => slots.names().flatMap((name) => {
    const child = slots.live(name);
    return child?.connected ? [[name, child] as const] : [];
  });
  /** Sends a chaos command to every node still running. */
  const broadcast = (command: ChaosCommand) => {
    for (const [, child] of running()) child.send({ chaos: command });
  };
  // One per run, reused by restarts, so only this run's coordinators can join.
  const env = { ...process.env, [TOKEN_VARIABLE]: randomBytes(32).toString("hex") };
  const forkCoordinator = (id: string) => {
    const child = fork(fileURLToPath(import.meta.url), [id], { execArgv: ["--import", "tsx"], env: { ...env, [SPEED_VARIABLE]: String(speed.scale) } });
    child.on("exit", (code, signal) => {
      // A coordinator that exits by itself, such as on a busy port, would fail again.
      const restart = !stopping && signal !== null;
      if (!stopping && slots.live(id) === child) {
        console.log(`[cluster] ${id} (pid ${child.pid}) exited (${signal ?? code}); ${!restart ? "not restarting" : slots.held(id) ? `down until: npm run chaos -- restart ${id}` : `restarting in ${RESTART_AFTER_MS} ms`}`);
      }
      slots.exited(id, child, { restart });
    });
    return child;
  };
  const workerNames: string[] = [];
  const workerScript = fileURLToPath(new URL("./worker.ts", import.meta.url));
  const forkWorker = (name: string) => {
    if (!workerNames.includes(name)) workerNames.push(name);
    const child = fork(workerScript, [name, String(WORKER_MS_PER_TILE)], { execArgv: ["--import", "tsx"], env: { ...process.env, [SPEED_VARIABLE]: String(speed.scale) } });
    child.on("exit", (code, signal) => {
      if (!stopping) console.log(`[cluster] ${name} exited (${signal ?? code}); down until: npm run chaos -- restart ${name}`);
      slots.exited(name, child, { restart: false });
    });
    return child;
  };
  // One live process per node: a restart command and the auto-restart never both start one.
  const slots: NodeSlots<ChildProcess> = new NodeSlots({
    start: (name) => {
      const child = isWorker(name) ? forkWorker(name) : forkCoordinator(name);
      watch(name, child);
      return child;
    },
    clock: systemClock,
    restartAfterMs: RESTART_AFTER_MS,
  });
  Object.keys(ADDRESSES).forEach((id) => slots.start(id));
  for (let n = 1; n <= WORKERS; n++) slots.start(`worker-${n}`);
  /** The running coordinator leading in the highest term, if any. */
  const leader = () => {
    let best: { id: string; term: number } | undefined;
    for (const id of Object.keys(ADDRESSES)) {
      const report = statuses.get(id);
      if (slots.live(id)?.connected && report?.kind === "coordinator" && report.role === "leader" && (!best || report.term > best.term)) best = { id, term: report.term };
    }
    return best?.id;
  };
  const handle = async (command: ChaosCommand): Promise<ControlReply> => {
    const unknown = (name: string): ControlReply => ({
      ok: false,
      error: `${name} is not a running node this cluster started; nodes: ${slots.names().join(", ")}`,
    });
    switch (command.type) {
      case "kill": {
        const child = slots.live(command.node);
        if (!child?.connected) return unknown(command.node);
        slots.hold(command.node);
        child.kill("SIGKILL");
        return { ok: true, did: `killed ${command.node} (pid ${child.pid}); down until restarted` };
      }
      case "restart": {
        const restarted = slots.restart(command.node);
        return restarted.ok ? { ok: true, did: `restarted ${command.node}` } : restarted;
      }
      case "add-worker": {
        if (workerNames.length >= MAX_WORKERS) return { ok: false, error: `the cluster already has ${MAX_WORKERS} workers, the most it starts` };
        let n = workerNames.length + 1;
        while (workerNames.includes(`worker-${n}`)) n++;
        slots.start(`worker-${n}`);
        return { ok: true, did: `started worker-${n}` };
      }
      case "new-job": {
        const to = leader();
        if (!to) return { ok: false, error: "no leader to take the job; try again once one is elected" };
        // Zooms in the saved log count too, so one left from before a restart blocks the next.
        const zooms = [...zoomJobs, ...[...frames.values()].map((frame) => frame.job).filter((job) => zoomFrame(job.id))];
        const busy = unfinishedZoom(zooms, (job) => Object.keys(frames.get(job)?.tiles ?? {}).length);
        if (busy) return { ok: false, error: `${busy} is still rendering; one zoom at a time, so start the next once it finishes` };
        const name = `zoom-${Date.now().toString(36)}`;
        const zoom = zoomSequence(name);
        zoomJobs.push(...zoom);
        // Every coordinator keeps the jobs, so whichever leads next submits any the log lacks.
        for (const [id, child] of running()) if (!isWorker(id)) child.send({ jobs: zoom });
        return { ok: true, did: `submitted ${name}: ${zoom.length} frames of ${zoom[0]!.width}x${zoom[0]!.height} to ${to}` };
      }
      case "slow":
      case "lie": {
        const child = slots.live(command.worker);
        if (!child?.connected || !isWorker(command.worker)) return unknown(command.worker);
        child.send({ chaos: command });
        return {
          ok: true,
          did: command.type === "slow" ? `${command.worker} now takes ${command.ms} ms per tile` : `${command.worker} ${command.on ? "now returns wrong results" : "returns right results again"}`,
        };
      }
      case "partition": {
        const missing = command.groups.flat().find((name) => !slots.names().includes(name));
        if (missing) return unknown(missing);
        partition = command;
        broadcast(command);
        return { ok: true, did: `partitioned ${command.groups.map((group) => group.join(",")).join(" | ")}` };
      }
      case "heal":
        partition = undefined;
        broadcast(command);
        return { ok: true, did: "healed: every node reaches every other" };
      case "speed": {
        speed = command;
        // One agreed instant for every node, so none runs at the old speed while another runs at the new.
        const change = speedChange(command.scale, Date.now());
        for (const [, child] of running()) child.send({ speed: change });
        return { ok: true, did: `every node now runs at ${command.scale}x speed` };
      }
      case "status":
        return { ok: true, did: "status", status: clusterStatus() };
    }
  };
  const clusterStatus = (): ClusterStatus => ({
    partition: partition?.groups ?? null,
    speed: speed.scale,
    coordinators: Object.keys(ADDRESSES),
    workers: workerNames,
    down: slots.names().filter((name) => !slots.live(name)?.connected),
    nodes: Object.fromEntries(statuses.entries()),
  });
  mkdirSync(DATA_DIR, { recursive: true });
  const control = serveControl(CONTROL_SOCKET, handle).then((server) => {
    console.log(`[cluster] chaos control on ${CONTROL_SOCKET}; try: npm run chaos -- status`);
    return server;
  });
  // A fresh secret each run, kept in memory: only someone shown this URL can open the dashboard.
  const dashboard = serveDashboard({
    port: DASHBOARD_PORT,
    token: randomBytes(32).toString("hex"),
    staticDir: DASHBOARD_DIR,
    everyMs: STATUS_EVERY_MS,
    snapshot: () => ({
      status: clusterStatus(),
      frames: [...frames.values()].map(({ job, tiles }) => {
        const sequence = zoomFrame(job.id);
        return { job, tiles, ...(sequence && { sequence }) };
      }),
    }),
    iterations: (job, tile) => frames.get(job)?.iterations.get(tile),
    handle,
  }).then(
    (server) => {
      console.log(`[cluster] dashboard: open ${server.url}`);
      return server;
    },
    (error: Error) => console.error(`[cluster] cannot serve the dashboard on port ${DASHBOARD_PORT}: ${error.message}`),
  );

  const passing = setInterval(() => {
    const events = feed.drain();
    if (events.length) void dashboard.then((server) => server?.broadcast({ type: "messages", events }));
  }, MESSAGES_EVERY_MS);

  const stop = () => {
    stopping = true;
    clearInterval(passing);
    for (const [, child] of running()) child.kill();
    void control.then((server) => server.close());
    void dashboard.then((server) => server?.close());
    rmSync(CONTROL_SOCKET, { force: true });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
