// Starts three coordinators as separate processes on localhost:
//   npx tsx scripts/cluster.ts        (or npm run cluster)
// Each saves its state under .data/. Kill one with `kill <pid>` and this
// script starts it again two seconds later from its saved state. Ctrl-C stops all.
// With an id argument (a, b or c) it runs just that coordinator.
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startCoordinator } from "../src/coordinator/node.js";

const ADDRESSES = { a: "ws://127.0.0.1:4101", b: "ws://127.0.0.1:4102", c: "ws://127.0.0.1:4103" };
const DATA_DIR = fileURLToPath(new URL("../.data/", import.meta.url));
const RESTART_AFTER_MS = 2000;

const id = process.argv[2];
if (id) runCoordinator(id);
else runCluster();

function runCoordinator(id: string): void {
  const log = (line: string) => console.log(`[${id}] ${line}`);
  const coordinator = startCoordinator({
    id,
    addresses: ADDRESSES,
    dataDir: DATA_DIR,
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
  const spawn = (id: string) => {
    const child = fork(fileURLToPath(import.meta.url), [id], { execArgv: ["--import", "tsx"] });
    children.set(id, child);
    child.on("exit", (code, signal) => {
      if (stopping) return;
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
