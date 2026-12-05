// Starts three coordinators and three workers as separate processes on
// localhost, and renders one frame:
//   npx tsx scripts/cluster.ts        (or npm run cluster)
// Each coordinator saves its state under .data/, and the finished frame is
// written to .data/frames/<job id>.png. Kill a coordinator with `kill <pid>`
// and this script starts it again two seconds later from its saved state.
// Kill workers, or start more with `npm run worker`, at any time. Ctrl-C stops all.
// With an id argument (a, b or c) it runs just that coordinator, which needs
// the cluster's token in CLUSTER_TOKEN.
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { writePng } from "../src/coordinator/frame-image.js";
import { startCoordinator } from "../src/coordinator/node.js";
import { assembleFrame, shade } from "../src/jobs/mandelbrot.js";
import type { JobSpec } from "../src/protocol/messages.js";
import { ADDRESSES, WORKER_ADDRESSES } from "./addresses.js";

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
  const coordinator = startCoordinator({
    id,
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
      if (event.type === "job-added") log(`job ${event.job.id}: ${event.job.width}x${event.job.height} frame`);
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
  // Stop with the cluster script, so no coordinator outlives it.
  process.on("disconnect", () => void coordinator.stop().then(() => process.exit(0)));
}

function runCluster(): void {
  const children = new Map<string, ChildProcess>();
  let stopping = false;
  // One per run, reused by restarts, so only this run's coordinators can join.
  const env = { ...process.env, [TOKEN_VARIABLE]: randomBytes(32).toString("hex") };
  const spawn = (id: string) => {
    const child = fork(fileURLToPath(import.meta.url), [id], { execArgv: ["--import", "tsx"], env });
    children.set(id, child);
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
    children.set(name, child);
    child.on("exit", (code, signal) => !stopping && console.log(`[cluster] ${name} exited (${signal ?? code}); not restarting`));
  }
  const stop = () => {
    stopping = true;
    for (const child of children.values()) child.kill();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
