// Starts three coordinators and three workers as separate processes on
// localhost, and renders one frame:
//   npx tsx scripts/cluster.ts        (or npm run cluster)
// Each coordinator saves its state under .data/, and the finished frame is
// written to .data/frames/<job id>.png. Kill a coordinator with `kill <pid>`
// and this script starts it again two seconds later from its saved state.
// Kill workers, or start more with `npm run worker`, at any time. Ctrl-C stops all.
// `npm run chaos -- <command>` kills, slows, makes lie and partitions the
// nodes this script started, through a control socket at .data/control.sock
// that only this user can open (src/chaos/control.ts).
// With an id argument (a, b or c) it runs just that coordinator, which needs
// the cluster's token in CLUSTER_TOKEN.
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { PartitionFilter, type ChaosCommand } from "../src/chaos/command.js";
import { serveControl, type ControlReply } from "../src/chaos/control.js";
import { writePng } from "../src/coordinator/frame-image.js";
import { startCoordinator } from "../src/coordinator/node.js";
import { assembleFrame, shade, tileCount } from "../src/jobs/mandelbrot.js";
import type { JobSpec } from "../src/protocol/messages.js";
import { ADDRESSES, CONTROL_SOCKET, WORKER_ADDRESSES } from "./addresses.js";

const DATA_DIR = fileURLToPath(new URL("../.data/", import.meta.url));
const RESTART_AFTER_MS = 2000;
const WORKERS = 3;
/** Slows each worker down so there is time to kill things mid-frame. */
const WORKER_MS_PER_TILE = 300;
/** 64 tiles of 32x32; each tile result is about 4 KB in the log. */
const JOB: JobSpec = {
  id: "mandelbrot-1",
  width: 256,
  height: 256,
  tileSize: 32,
  centerX: -0.6,
  centerY: 0,
  pixelSize: 2.6 / 256,
  maxIterations: 255,
};
/** Carries the per-run secret from this script to its coordinators. Never written anywhere. */
const TOKEN_VARIABLE = "CLUSTER_TOKEN";
/** How often each node reports its state to this script, for `chaos status`. */
const STATUS_EVERY_MS = 500;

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
  /** Tiles committed and in total, by job. */
  const progress = new Map<string, { done: number; total: number }>();
  const coordinator = startCoordinator({
    id,
    reaches: partition.reaches,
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
      // Submitting again is safe: a job id already in the log is skipped.
      if (role === "leader") coordinator.accept({ type: "job", job: JOB });
    },
    onJob: (event) => {
      if (event.type === "job-added") {
        progress.set(event.job.id, { done: 0, total: tileCount(event.job) });
        log(`job ${event.job.id}: ${event.job.width}x${event.job.height} frame`);
      }
      if (event.type === "tile-done") progress.set(event.job.id, { done: event.done, total: event.total });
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
  process.on("message", (message: { chaos?: ChaosCommand }) => {
    const command = message.chaos;
    if (command?.type === "partition") partition.set(command.groups);
    else if (command?.type === "heal") partition.heal();
    else return;
    log(`chaos: ${command.type} applied`);
  });
  const reporting = setInterval(() => {
    const { role, term, leaderId, commitIndex } = coordinator.status();
    const now = Date.now();
    const heartbeats = Object.fromEntries([...coordinator.membership.lastHeard].map(([worker, at]) => [worker, now - at]));
    const leases = coordinator.scheduler.leases.map(({ job, tile, worker, startedAt }) => ({ job, tile, worker, ms: now - startedAt }));
    const jobs = Object.fromEntries(progress);
    const status = { kind: "coordinator", pid: process.pid, role, term, leaderId, commitIndex, heartbeats, leases, liars: coordinator.scheduler.liars, jobs };
    process.send?.({ status });
  }, STATUS_EVERY_MS);
  // Stop with the cluster script, so no coordinator outlives it.
  process.on("disconnect", () => {
    clearInterval(reporting);
    void coordinator.stop().then(() => process.exit(0));
  });
}

function runCluster(): void {
  const children = new Map<string, ChildProcess>();
  /** Each node's latest report, for `chaos status`. */
  const statuses = new Map<string, unknown>();
  /** The partition in force, sent again to a restarted coordinator. */
  let partition: Extract<ChaosCommand, { type: "partition" }> | undefined;
  let stopping = false;
  const watch = (name: string, child: ChildProcess) => {
    children.set(name, child);
    child.on("message", (message: { status?: unknown }) => {
      if (message.status !== undefined) statuses.set(name, message.status);
    });
    child.on("exit", () => children.get(name) === child && statuses.delete(name));
    if (partition) child.send({ chaos: partition });
  };
  /** Sends a chaos command to every node still running. */
  const broadcast = (command: ChaosCommand) => {
    for (const child of children.values()) if (child.connected) child.send({ chaos: command });
  };
  // One per run, reused by restarts, so only this run's coordinators can join.
  const env = { ...process.env, [TOKEN_VARIABLE]: randomBytes(32).toString("hex") };
  const spawn = (id: string) => {
    const child = fork(fileURLToPath(import.meta.url), [id], { execArgv: ["--import", "tsx"], env });
    watch(id, child);
    child.on("exit", (code, signal) => {
      if (stopping) return;
      // A coordinator that exits by itself, such as on a busy port, would fail again.
      if (!signal) return console.log(`[cluster] ${id} exited with code ${code}; not restarting`);
      console.log(`[cluster] ${id} (pid ${child.pid}) exited (${signal ?? code}); restarting in ${RESTART_AFTER_MS} ms`);
      setTimeout(() => spawn(id), RESTART_AFTER_MS);
    });
  };
  Object.keys(ADDRESSES).forEach(spawn);
  const workerScript = fileURLToPath(new URL("./worker.ts", import.meta.url));
  for (let n = 1; n <= WORKERS; n++) {
    const name = `worker-${n}`;
    const child = fork(workerScript, [name, String(WORKER_MS_PER_TILE)], { execArgv: ["--import", "tsx"] });
    watch(name, child);
    child.on("exit", (code, signal) => !stopping && console.log(`[cluster] ${name} exited (${signal ?? code}); not restarting`));
  }

  const isWorker = (name: string) => !Object.hasOwn(ADDRESSES, name);
  const handle = async (command: ChaosCommand): Promise<ControlReply> => {
    const unknown = (name: string): ControlReply => ({
      ok: false,
      error: `${name} is not a running node this cluster started; nodes: ${[...children.keys()].join(", ")}`,
    });
    switch (command.type) {
      case "kill": {
        const child = children.get(command.node);
        if (!child?.connected) return unknown(command.node);
        child.kill("SIGKILL");
        const after = isWorker(command.node) ? "not restarting" : `restarting in ${RESTART_AFTER_MS} ms`;
        return { ok: true, did: `killed ${command.node} (pid ${child.pid}); ${after}` };
      }
      case "slow":
      case "lie": {
        const child = children.get(command.worker);
        if (!child?.connected || !isWorker(command.worker)) return unknown(command.worker);
        child.send({ chaos: command });
        return {
          ok: true,
          did: command.type === "slow" ? `${command.worker} now takes ${command.ms} ms per tile` : `${command.worker} ${command.on ? "now returns wrong results" : "returns right results again"}`,
        };
      }
      case "partition": {
        const missing = command.groups.flat().find((name) => !children.has(name));
        if (missing) return unknown(missing);
        partition = command;
        broadcast(command);
        return { ok: true, did: `partitioned ${command.groups.map((group) => group.join(",")).join(" | ")}` };
      }
      case "heal":
        partition = undefined;
        broadcast(command);
        return { ok: true, did: "healed: every node reaches every other" };
      case "status":
        return { ok: true, did: "status", status: { partition: partition?.groups ?? null, nodes: Object.fromEntries(statuses) } };
    }
  };
  mkdirSync(DATA_DIR, { recursive: true });
  const control = serveControl(CONTROL_SOCKET, handle).then((server) => {
    console.log(`[cluster] chaos control on ${CONTROL_SOCKET}; try: npm run chaos -- status`);
    return server;
  });

  const stop = () => {
    stopping = true;
    for (const child of children.values()) child.kill();
    void control.then((server) => server.close());
    rmSync(CONTROL_SOCKET, { force: true });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
