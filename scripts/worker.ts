// A Node worker for the cluster that scripts/cluster.ts starts:
//   npm run worker -- [name] [ms per tile]
// It needs no cluster token. Start and kill as many as you like while a job runs.
// Started by scripts/cluster.ts, it also takes chaos commands (slow, lie,
// partition, heal) over IPC and reports its state back.
import type { ChaosCommand } from "../src/chaos/command.js";
import { PartitionFilter } from "../src/chaos/command.js";
import { lyingCompute } from "../src/chaos/lie.js";
import { systemClock } from "../src/coordinator/node.js";
import { computeTile } from "../src/jobs/mandelbrot.js";
import { seededRandom } from "../src/transport/random.js";
import { WorkerConnector } from "../src/transport/worker-websocket.js";
import { startWorker } from "../src/worker/worker.js";
import { WORKER_ADDRESSES } from "./addresses.js";

const STATUS_EVERY_MS = 500;

const name = process.argv[2] ?? `worker-${process.pid}`;
let msPerTile = Number(process.argv[3] ?? 0);
let lying = false;
let computed = 0;
// Each liar shifts counts by its own amount, so two liars do not agree with each other.
const lie = lyingCompute(1 + ([...name].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 97));
const partition = new PartitionFilter();
const transport = new WorkerConnector(WORKER_ADDRESSES, partition.reaches);
const worker = startWorker({
  id: name,
  coordinators: Object.keys(WORKER_ADDRESSES),
  transport,
  clock: systemClock,
  random: seededRandom(Math.floor(Math.random() * 2 ** 32)),
  computeMs: () => msPerTile,
  compute: (job, tile) => (lying ? lie : computeTile)(job, tile),
  onTile: (job, tile) => {
    computed++;
    console.log(`[${name}] computed ${job.id} tile ${tile} for ${worker.target}${lying ? " (wrong on purpose)" : ""}`);
  },
});
console.log(`[${name}] pid ${process.pid} started, ${msPerTile} ms per tile`);

process.on("message", (message: { chaos?: ChaosCommand }) => {
  const command = message.chaos;
  if (command?.type === "slow") msPerTile = command.ms;
  else if (command?.type === "lie") lying = command.on;
  else if (command?.type === "partition") partition.set(command.groups);
  else if (command?.type === "heal") partition.heal();
  else return;
  console.log(`[${name}] chaos: ${command.type} applied`);
});
const report = () =>
  process.send?.({ status: { kind: "worker", pid: process.pid, target: worker.target, msPerTile, lying, computed } });
const reporting = setInterval(report, STATUS_EVERY_MS);

const stop = () => {
  clearInterval(reporting);
  worker.stop();
  transport.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("disconnect", stop);
