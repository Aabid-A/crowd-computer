// Starts three coordinators as separate processes on localhost:
//   npx tsx scripts/cluster.ts        (or npm run cluster)
// Each saves its state under .data/. Kill one with `kill <pid>` and this
// script starts it again two seconds later from its saved state. Ctrl-C stops all.
// With an id argument (a, b or c) it runs just that coordinator, which needs
// the cluster's token in CLUSTER_TOKEN.
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startCoordinator } from "../src/coordinator/node.js";

const ADDRESSES = { a: "ws://127.0.0.1:4101", b: "ws://127.0.0.1:4102", c: "ws://127.0.0.1:4103" };
const DATA_DIR = fileURLToPath(new URL("../.data/", import.meta.url));
const RESTART_AFTER_MS = 2000;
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
    dataDir: DATA_DIR,
    token,
    onListenError: (address, error) => {
      console.error(`[${id}] cannot listen on ${address}: ${error.message}`);
      process.exit(1);
    },
    onChange: ({ role, term, leaderId }) => {
      log(`${role} in term ${term}${role === "follower" && leaderId ? `, leader ${leaderId}` : ""}`);
      // A log entry per election, so a restart has a log to bring back.
      if (role === "leader") coordinator.accept({ elected: id, term });
    },
    onCommit: (index, entry) => log(`committed log entry ${index}: ${JSON.stringify(entry.command)}`),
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
  const stop = () => {
    stopping = true;
    for (const child of children.values()) child.kill();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
