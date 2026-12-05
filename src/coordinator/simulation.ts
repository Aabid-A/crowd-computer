// Test helper: three coordinators and any number of workers rendering on the
// simulated transport, with coordinator crashes and workers that join and die.
import type { JobSpec, Message, WorkerChannelMessage } from "../protocol/messages.js";
import { MemoryStore } from "../raft/store.js";
import { SimulatedClock } from "../transport/clock.js";
import { seededRandom } from "../transport/random.js";
import { SimulatedTransport } from "../transport/simulated.js";
import type { Endpoint, NodeId, Receive, Transport } from "../transport/transport.js";
import { startWorker, type Worker, type WorkerOptions } from "../worker/worker.js";
import { assembleFrame } from "../jobs/mandelbrot.js";
import { runCoordinator } from "./node.js";

export const COORDINATORS = ["a", "b", "c"];

/** Lets a restarted node join again under the same id: messages go to its latest receiver. */
function rejoinable<M>(network: SimulatedTransport<M>): Transport<M> {
  const receivers = new Map<NodeId, Receive<M>>();
  const endpoints = new Map<NodeId, Endpoint<M>>();
  return {
    join(id, receive) {
      receivers.set(id, receive);
      if (!endpoints.has(id)) endpoints.set(id, network.join(id, (from, message) => receivers.get(id)!(from, message)));
      return endpoints.get(id)!;
    },
  };
}

export function simulateRender(seed: number) {
  const clock = new SimulatedClock();
  const network = new SimulatedTransport<Message>({ clock, random: seededRandom(seed) });
  const workerNetwork = new SimulatedTransport<WorkerChannelMessage>({ clock, random: seededRandom(seed + 1) });
  const transport = rejoinable(network);
  const workerTransport = rejoinable(workerNetwork);
  const stores = new Map(COORDINATORS.map((id) => [id, new MemoryStore()]));
  const coordinators = new Map<NodeId, ReturnType<typeof runCoordinator>>();
  const workers = new Map<NodeId, Worker>();
  /** Finished frames by coordinator, as each assembled it from committed tile results. */
  const frames = new Map<NodeId, Uint16Array>();
  const crashed = new Set<NodeId>();
  let starts = 0;

  const start = (id: NodeId) => {
    const coordinator = runCoordinator({
      id,
      coordinators: COORDINATORS,
      clock,
      random: seededRandom(seed * 101 + starts++),
      store: stores.get(id)!,
      transport,
      workers: workerTransport,
      onJob: (event) => {
        if (event.type !== "frame-done") return;
        frames.set(id, assembleFrame(event.job, (tile) => event.results.get(tile)!.iterations));
      },
    });
    coordinators.set(id, coordinator);
    crashed.delete(id);
  };
  COORDINATORS.forEach(start);

  const live = () => [...coordinators].filter(([id]) => !crashed.has(id)).map(([, coordinator]) => coordinator);
  return {
    clock,
    network,
    workerNetwork,
    coordinators,
    workers,
    frames,
    /** The live coordinator that leads in the highest term, if any. */
    leader: () =>
      live()
        .filter((c) => c.status().role === "leader")
        .sort((x, y) => y.status().term - x.status().term)[0],
    crash(id: NodeId) {
      coordinators.get(id)!.stop();
      crashed.add(id);
    },
    restart(id: NodeId) {
      start(id);
    },
    /** Starts a worker that takes `computeMs` per tile, computing with `compute` if given (such as a liar's). */
    addWorker(id: NodeId, computeMs = 200, compute?: WorkerOptions["compute"]) {
      const random = seededRandom(seed * 7 + workers.size);
      const options = { id, coordinators: COORDINATORS, transport: workerTransport, clock, random, computeMs };
      workers.set(id, startWorker({ ...options, ...(compute && { compute }) }));
    },
    /** Kills a worker: it stops without a word, mid-tile or not. */
    killWorker(id: NodeId) {
      workers.get(id)!.stop();
    },
    /** Runs until a leader is known, then submits `job` to it. */
    submit(job: JobSpec) {
      for (let waited = 0; !this.leader(); waited += 10) {
        if (waited > 10_000) throw new Error("no leader");
        clock.advance(10);
      }
      this.leader()!.accept({ type: "job", job });
    },
    /** Advances time in steps until `done` holds, or fails after `limitMs`. */
    runUntil(done: () => boolean, limitMs = 120_000) {
      for (let waited = 0; !done(); waited += 50) {
        if (waited > limitMs) throw new Error(`not done after ${limitMs} ms`);
        clock.advance(50);
      }
    },
  };
}
