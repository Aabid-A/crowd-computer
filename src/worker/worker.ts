// The worker loop, shared by Node and browser workers: heartbeats to one
// coordinator, follows it to the leader, computes the tiles it is assigned.
// Browser-safe: the clock, randomness and transport are passed in.
import type { JobSpec, WorkerChannelMessage } from "../protocol/messages.js";
import { computeTile } from "../jobs/mandelbrot.js";
import type { Clock } from "../transport/clock.js";
import type { Random } from "../transport/random.js";
import type { NodeId, Transport } from "../transport/transport.js";

export const DEFAULT_WORKER_TIMING = {
  heartbeatMs: 500,
  /** Heartbeats without a reply before the worker tries another coordinator. */
  silentHeartbeats: 4,
};

export interface WorkerOptions {
  id: NodeId;
  /** Coordinator ids the transport can reach. */
  coordinators: NodeId[];
  transport: Transport<WorkerChannelMessage>;
  clock: Clock;
  random: Random;
  heartbeatMs?: number;
  /** How long a tile takes before its result is sent, or a function giving it per tile. 0 by default. */
  computeMs?: number | (() => number);
  /** Computes a tile. Replace it to make a worker that returns wrong results. */
  compute?: (job: JobSpec, tile: number) => number[];
  /** Called with each tile the worker finishes. */
  onTile?: (job: JobSpec, tile: number) => void;
}

export interface Worker {
  /** The coordinator the worker is talking to. */
  readonly target: NodeId;
  /** Stops the worker as if it died: no more heartbeats or results. */
  stop(): void;
}

export function startWorker({
  id,
  coordinators,
  transport,
  clock,
  random,
  heartbeatMs = DEFAULT_WORKER_TIMING.heartbeatMs,
  computeMs = 0,
  compute = computeTile,
  onTile,
}: WorkerOptions): Worker {
  const pick = (except?: NodeId) => {
    const choices = coordinators.filter((coordinator) => coordinator !== except);
    return choices[Math.floor(random() * choices.length)] ?? coordinators[0]!;
  };
  let target = pick();
  let lastHeard = clock.now();
  let stopped = false;
  const timers = new Set<() => void>();
  const later = (delayMs: number, run: () => void) => {
    const cancel = clock.setTimer(delayMs, () => {
      timers.delete(cancel);
      if (!stopped) run();
    });
    timers.add(cancel);
  };
  const switchTo = (coordinator: NodeId) => {
    target = coordinator;
    lastHeard = clock.now();
  };

  const endpoint = transport.join(id, (from, message) => {
    if (stopped) return;
    if (from === target) lastHeard = clock.now();
    switch (message.type) {
      case "leader":
        if (from !== target) return;
        if (message.leader === null) switchTo(pick(target));
        else if (message.leader !== target && coordinators.includes(message.leader)) switchTo(message.leader);
        return;
      case "assign": {
        const { job, tile } = message;
        later(typeof computeMs === "number" ? computeMs : computeMs(), () => {
          endpoint.send(target, { type: "result", job: job.id, tile, iterations: compute(job, tile) });
          onTile?.(job, tile);
        });
        return;
      }
    }
  });

  const beat = () => {
    if (clock.now() - lastHeard >= heartbeatMs * DEFAULT_WORKER_TIMING.silentHeartbeats) switchTo(pick(target));
    endpoint.send(target, { type: "heartbeat" });
    later(heartbeatMs, beat);
  };
  beat();

  return {
    get target() {
      return target;
    },
    stop() {
      stopped = true;
      for (const cancel of timers) cancel();
      timers.clear();
    },
  };
}
