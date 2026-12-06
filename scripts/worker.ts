// A Node worker for the cluster that scripts/cluster.ts starts:
//   npm run worker -- [name] [ms per tile]
// It needs no cluster token. Start and kill as many as you like while a job runs.
// Started by scripts/cluster.ts, it also takes chaos commands (slow, lie,
// partition, heal) and speed changes over IPC and reports its state back.
import type { ChaosCommand } from "../src/chaos/command.js";
import { PartitionFilter } from "../src/chaos/command.js";
import { lyingCompute } from "../src/chaos/lie.js";
import { kindOf, MessageFeed } from "../src/chaos/message-feed.js";
import { applySpeed, startingSpeed, type SpeedChange } from "../src/chaos/speed.js";
import type { CoordinatorReply, WorkerChannelMessage, WorkerMessage } from "../src/protocol/messages.js";
import type { Endpoint, NodeId, Receive } from "../src/transport/transport.js";
import { systemClock } from "../src/coordinator/node.js";
import { computeTile } from "../src/jobs/mandelbrot.js";
import type { WorkerReport } from "../src/chaos/dashboard-messages.js";
import { ScaledClock } from "../src/transport/clock.js";
import { seededRandom } from "../src/transport/random.js";
import { WorkerConnector } from "../src/transport/worker-websocket.js";
import { startWorker } from "../src/worker/worker.js";
import { STATUS_EVERY_MS, WORKER_ADDRESSES } from "./addresses.js";

const name = process.argv[2] ?? `worker-${process.pid}`;
let msPerTile = Number(process.argv[3] ?? 0);
let lying = false;
let computed = 0;
// Each liar shifts counts by its own amount, so two liars do not agree with each other.
const lie = lyingCompute(1 + ([...name].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 97));
const partition = new PartitionFilter();
// Heartbeats and tile time run on it, so the speed command slows them with the coordinators.
const clock = new ScaledClock(systemClock, startingSpeed(process.env));
const transport = new WorkerConnector(WORKER_ADDRESSES, partition.reaches);
// Notes what the worker sends and receives for the dashboard's network view:
// a worker names itself, where a coordinator knows it only by its connection.
const feed = new MessageFeed();
const note = (from: string, to: string, message: WorkerChannelMessage) => {
  const kind = kindOf(message);
  if (kind) feed.add(kind, from, to);
};
const tapped = {
  join(id: NodeId, receive: Receive<CoordinatorReply>): Endpoint<WorkerMessage> {
    const endpoint = transport.join(id, (from, message) => {
      note(from, name, message);
      receive(from, message);
    });
    return {
      send(to, message) {
        note(name, to, message);
        endpoint.send(to, message);
      },
    };
  },
};
const worker = startWorker({
  id: name,
  coordinators: Object.keys(WORKER_ADDRESSES),
  transport: tapped,
  clock,
  random: seededRandom(Math.floor(Math.random() * 2 ** 32)),
  computeMs: () => msPerTile,
  compute: (job, tile) => (lying ? lie : computeTile)(job, tile),
  onTile: (job, tile) => {
    computed++;
    console.log(`[${name}] computed ${job.id} tile ${tile} for ${worker.target}${lying ? " (wrong on purpose)" : ""}`);
  },
});
console.log(`[${name}] pid ${process.pid} started, ${msPerTile} ms per tile`);

process.on("message", (message: { chaos?: ChaosCommand; speed?: SpeedChange }) => {
  if (message.speed) return applySpeed(clock, message.speed);
  const command = message.chaos;
  if (command?.type === "slow") msPerTile = command.ms;
  else if (command?.type === "lie") lying = command.on;
  else if (command?.type === "partition") partition.set(command.groups);
  else if (command?.type === "heal") partition.heal();
  else return;
  console.log(`[${name}] chaos: ${command.type} applied`);
});
const report = () => {
  const status: WorkerReport = { kind: "worker", pid: process.pid, target: worker.target, msPerTile, lying, computed, ports: transport.ports() };
  process.send?.({ status });
};
const reporting = setInterval(report, STATUS_EVERY_MS);
const passing = setInterval(() => {
  const events = feed.drain();
  if (events.length && process.connected) process.send?.({ messages: events });
}, 50);

const stop = () => {
  clearInterval(reporting);
  clearInterval(passing);
  worker.stop();
  transport.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("disconnect", stop);
