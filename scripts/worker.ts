// A Node worker for the cluster that scripts/cluster.ts starts:
//   npm run worker -- [name] [ms per tile]
// It needs no cluster token. Start and kill as many as you like while a job runs.
import { systemClock } from "../src/coordinator/node.js";
import { seededRandom } from "../src/transport/random.js";
import { WorkerConnector } from "../src/transport/worker-websocket.js";
import { startWorker } from "../src/worker/worker.js";
import { WORKER_ADDRESSES } from "./addresses.js";

const name = process.argv[2] ?? `worker-${process.pid}`;
const computeMs = Number(process.argv[3] ?? 0);
const transport = new WorkerConnector(WORKER_ADDRESSES);
const worker = startWorker({
  id: name,
  coordinators: Object.keys(WORKER_ADDRESSES),
  transport,
  clock: systemClock,
  random: seededRandom(Math.floor(Math.random() * 2 ** 32)),
  computeMs,
  onTile: (job, tile) => console.log(`[${name}] computed ${job.id} tile ${tile} for ${worker.target}`),
});
console.log(`[${name}] pid ${process.pid} started, ${computeMs} ms per tile`);
const stop = () => {
  worker.stop();
  transport.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("disconnect", stop);
