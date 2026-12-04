// Tiles, leases and reassignment. Pure: time and randomness are passed in,
// events go in and actions come out.
//
// Jobs and tile results come only from committed log entries, so every
// coordinator holds the same job state. Leases exist only on the leader and
// are dropped when it stops leading; a new leader leases the unfinished
// tiles again.
import type { Command, JobSpec, TileResultCommand } from "../protocol/messages.js";
import { fitsTile, tileCount } from "../jobs/mandelbrot.js";
import type { Random } from "../transport/random.js";
import type { NodeId } from "../transport/transport.js";

export interface Lease {
  job: string;
  tile: number;
  worker: NodeId;
  expiresAt: number;
}

export type SchedulerAction =
  /** Send the worker this tile. */
  | { type: "assign"; worker: NodeId; job: JobSpec; tile: number }
  /** Append this command to the log; it takes effect when it commits. */
  | { type: "propose"; command: TileResultCommand };

export type CommitEvent =
  | { type: "job-added"; job: JobSpec }
  | { type: "tile-done"; job: JobSpec; tile: number; worker: NodeId; done: number; total: number }
  | { type: "frame-done"; job: JobSpec; results: ReadonlyMap<number, TileResultCommand> };

interface JobState {
  spec: JobSpec;
  results: Map<number, TileResultCommand>;
}

const tileKey = (job: string, tile: number) => `${job}:${tile}`;

export class Scheduler {
  readonly #random: Random;
  readonly #leaseMs: number;
  /** Jobs in commit order. */
  readonly #jobs = new Map<string, JobState>();
  /** Leases by tile key. A result waiting to commit keeps its tile's lease. */
  readonly #leases = new Map<string, Lease & { proposed: boolean }>();

  constructor({ random, leaseMs }: { random: Random; leaseMs: number }) {
    this.#random = random;
    this.#leaseMs = leaseMs;
  }

  /** Applies a committed command. Repeats are skipped, so applying is idempotent. */
  commit(command: Command): CommitEvent[] {
    if (command.type === "job") {
      if (this.#jobs.has(command.job.id)) return [];
      this.#jobs.set(command.job.id, { spec: command.job, results: new Map() });
      return [{ type: "job-added", job: command.job }];
    }
    const job = this.#jobs.get(command.job);
    if (!job || job.results.has(command.tile) || !fitsTile(job.spec, command.tile, command.iterations)) return [];
    job.results.set(command.tile, command);
    this.#leases.delete(tileKey(command.job, command.tile));
    const total = tileCount(job.spec);
    const events: CommitEvent[] = [
      { type: "tile-done", job: job.spec, tile: command.tile, worker: command.worker, done: job.results.size, total },
    ];
    if (job.results.size === total) events.push({ type: "frame-done", job: job.spec, results: job.results });
    return events;
  }

  /**
   * A heartbeat from a live worker, on the leader. A worker with no lease gets
   * a free tile, if there is one.
   */
  heartbeat(now: number, worker: NodeId): SchedulerAction[] {
    this.expire(now);
    const holds = [...this.#leases.values()].some((lease) => lease.worker === worker && !lease.proposed);
    return holds ? [] : this.#assign(now, worker);
  }

  /**
   * A tile result from a worker, on the leader. A result from the worker
   * holding the tile's live lease, that fits the tile, is proposed for the
   * log once; the worker may take another tile. Which worker sent it stays
   * with the result.
   */
  result(now: number, worker: NodeId, job: string, tile: number, iterations: number[]): SchedulerAction[] {
    this.expire(now);
    const state = this.#jobs.get(job);
    if (!state || state.results.has(tile) || !fitsTile(state.spec, tile, iterations)) return [];
    const key = tileKey(job, tile);
    const lease = this.#leases.get(key);
    // Only the worker holding the tile's live lease may answer for it.
    if (!lease || lease.worker !== worker || lease.proposed) return [];
    // Until it commits the tile stays leased, so no one else is sent it.
    this.#leases.set(key, { job, tile, worker, expiresAt: now + this.#leaseMs, proposed: true });
    const command: TileResultCommand = { type: "tile-result", job, tile, worker, iterations };
    return [{ type: "propose", command }, ...this.#assign(now, worker)];
  }

  /** Releases the leases of a worker that left, so its tiles can go to others. */
  release(worker: NodeId): void {
    for (const [key, lease] of this.#leases) if (lease.worker === worker && !lease.proposed) this.#leases.delete(key);
  }

  /** Frees every tile whose lease has expired. */
  expire(now: number): void {
    for (const [key, lease] of this.#leases) if (lease.expiresAt <= now) this.#leases.delete(key);
  }

  /** Drops all leases, as when this coordinator stops leading. Job state stays. */
  clearLeases(): void {
    this.#leases.clear();
  }

  /** When the next lease expires, or undefined with none. */
  get deadline(): number | undefined {
    const times = [...this.#leases.values()].map((lease) => lease.expiresAt);
    return times.length ? Math.min(...times) : undefined;
  }

  get leases(): Lease[] {
    return [...this.#leases.values()].map(({ job, tile, worker, expiresAt }) => ({ job, tile, worker, expiresAt }));
  }

  /** Committed results of a job, by tile. */
  results(job: string): ReadonlyMap<number, TileResultCommand> | undefined {
    return this.#jobs.get(job)?.results;
  }

  /** Leases a random free tile of the oldest unfinished job to `worker`. */
  #assign(now: number, worker: NodeId): SchedulerAction[] {
    for (const { spec, results } of this.#jobs.values()) {
      const free: number[] = [];
      for (let tile = 0; tile < tileCount(spec); tile++) {
        if (!results.has(tile) && !this.#leases.has(tileKey(spec.id, tile))) free.push(tile);
      }
      if (free.length === 0) continue;
      const tile = free[Math.floor(this.#random() * free.length)]!;
      this.#leases.set(tileKey(spec.id, tile), { job: spec.id, tile, worker, expiresAt: now + this.#leaseMs, proposed: false });
      return [{ type: "assign", worker, job: spec, tile }];
    }
    return [];
  }
}
