// Tiles, leases, verification and stragglers. Pure: time and randomness are
// passed in, events go in and actions come out.
//
// Jobs and tile results come only from committed log entries, so every
// coordinator holds the same job state. Leases, unverified results and tile
// times exist only on the leader and are dropped when it stops leading; a new
// leader leases the unfinished tiles again.
//
// A tile is leased to two workers, and to more until two results agree (see
// verify.ts). A tile whose worker takes far longer than the median tile time
// is a straggler and is leased to another worker as well; the first verified
// result wins and later ones are ignored.
import type { Command, JobSpec, TileResultCommand } from "../protocol/messages.js";
import { fitsTile, tileCount } from "../jobs/mandelbrot.js";
import type { Random } from "../transport/random.js";
import type { NodeId } from "../transport/transport.js";
import { Verifier } from "./verify.js";

export interface Lease {
  job: string;
  tile: number;
  worker: NodeId;
  startedAt: number;
  expiresAt: number;
}

export type SchedulerAction =
  /** Send the worker this tile. */
  | { type: "assign"; worker: NodeId; job: JobSpec; tile: number }
  /** Append this command to the log; it takes effect when it commits. */
  | { type: "propose"; command: TileResultCommand };

export type CommitEvent =
  | { type: "job-added"; job: JobSpec }
  | { type: "tile-done"; job: JobSpec; tile: number; workers: NodeId[]; rejected: NodeId[]; done: number; total: number }
  | { type: "frame-done"; job: JobSpec; results: ReadonlyMap<number, TileResultCommand> };

interface JobState {
  spec: JobSpec;
  results: Map<number, TileResultCommand>;
}

/** A lease running this many times the median tile time makes its tile a straggler. */
export const STRAGGLER_FACTOR = 3;
/** Tile times needed before any lease counts as a straggler. */
const MIN_TILE_TIMES = 5;
/** How many recent tile times the median is taken over. */
const TILE_TIMES_KEPT = 64;

const tileKey = (job: string, tile: number) => `${job}:${tile}`;

export class Scheduler {
  readonly #leaseMs: number;
  readonly #verifier: Verifier;
  /** Jobs in commit order. */
  readonly #jobs = new Map<string, JobState>();
  /** Each worker holds at most one lease. */
  readonly #leases = new Map<NodeId, Lease>();
  /** Tiles verified and proposed but not yet committed, with when the proposal is given up. */
  readonly #proposed = new Map<string, number>();
  /** How long recent results took, from lease to result. */
  readonly #tileTimes: number[] = [];

  constructor({ random, leaseMs }: { random: Random; leaseMs: number }) {
    this.#leaseMs = leaseMs;
    this.#verifier = new Verifier({ random });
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
    const key = tileKey(command.job, command.tile);
    this.#proposed.delete(key);
    this.#verifier.forget(key);
    // `rejected` is not used to catch workers here: each coordinator names its
    // own worker connections, so a name from another leader may be someone else.
    this.#dropLeases((lease) => tileKey(lease.job, lease.tile) === key);
    const total = tileCount(job.spec);
    const { workers, rejected } = command;
    const events: CommitEvent[] = [
      { type: "tile-done", job: job.spec, tile: command.tile, workers, rejected, done: job.results.size, total },
    ];
    if (job.results.size === total) events.push({ type: "frame-done", job: job.spec, results: job.results });
    return events;
  }

  /**
   * A heartbeat from a live worker, on the leader. A worker with no lease,
   * not caught lying, gets a tile if one needs a worker.
   */
  heartbeat(now: number, worker: NodeId): SchedulerAction[] {
    this.expire(now);
    return this.#leases.has(worker) ? [] : this.#assign(now, worker);
  }

  /**
   * A tile result from a worker, on the leader. Only a result from a worker
   * holding a live lease on the tile counts. Once two results agree the tile
   * is proposed for the log, with the agreeing and the rejected workers. The
   * worker may take another tile.
   */
  result(now: number, worker: NodeId, job: string, tile: number, iterations: number[]): SchedulerAction[] {
    this.expire(now);
    const state = this.#jobs.get(job);
    if (!state || state.results.has(tile) || !fitsTile(state.spec, tile, iterations)) return [];
    const lease = this.#leases.get(worker);
    // Only a worker holding a live lease on the tile may answer for it.
    if (!lease || lease.job !== job || lease.tile !== tile) return [];
    this.#leases.delete(worker);
    const key = tileKey(job, tile);
    // A straggler's result after the tile is verified is ignored.
    if (this.#proposed.has(key)) return this.#assign(now, worker);
    this.#tileTimes.push(now - lease.startedAt);
    if (this.#tileTimes.length > TILE_TIMES_KEPT) this.#tileTimes.shift();
    const verdict = this.#verifier.add(key, worker, iterations);
    if (verdict.type === "pending") return this.#assign(now, worker);
    this.#proposed.set(key, now + this.#leaseMs);
    // The tile's other workers and any caught liar are free of their leases.
    this.#dropLeases((other) => tileKey(other.job, other.tile) === key || this.#verifier.caught(other.worker));
    const { workers, rejected } = verdict;
    const command: TileResultCommand = { type: "tile-result", job, tile, workers, rejected, iterations: verdict.iterations };
    return [{ type: "propose", command }, ...this.#assign(now, worker)];
  }

  /** Releases the lease of a worker that left, so its tile can go to others. */
  release(worker: NodeId): void {
    this.#leases.delete(worker);
  }

  /** Frees every tile whose lease or proposal has expired. */
  expire(now: number): void {
    this.#dropLeases((lease) => lease.expiresAt <= now);
    for (const [key, until] of this.#proposed) if (until <= now) this.#proposed.delete(key);
  }

  /** Drops all leases and unverified results, as when this coordinator stops leading. Job state stays. */
  clearLeases(): void {
    this.#leases.clear();
    this.#proposed.clear();
    this.#verifier.clear();
  }

  /** When the next lease or proposal expires, or undefined with none. */
  get deadline(): number | undefined {
    const times = [...[...this.#leases.values()].map((lease) => lease.expiresAt), ...this.#proposed.values()];
    return times.length ? Math.min(...times) : undefined;
  }

  get leases(): Lease[] {
    return [...this.#leases.values()].map((lease) => ({ ...lease }));
  }

  /** Workers caught returning wrong results. */
  get liars(): NodeId[] {
    return this.#verifier.liars;
  }

  /** Committed results of a job, by tile. */
  results(job: string): ReadonlyMap<number, TileResultCommand> | undefined {
    return this.#jobs.get(job)?.results;
  }

  /** How long a lease may run before its tile counts as a straggler, once enough tiles are timed. */
  get #stragglerMs(): number {
    if (this.#tileTimes.length < MIN_TILE_TIMES) return Infinity;
    const sorted = [...this.#tileTimes].sort((x, y) => x - y);
    return STRAGGLER_FACTOR * sorted[Math.floor(sorted.length / 2)]!;
  }

  #dropLeases(drop: (lease: Lease) => boolean): void {
    for (const [worker, lease] of this.#leases) if (drop(lease)) this.#leases.delete(worker);
  }

  /**
   * Leases `worker` a tile of the oldest unfinished job that needs another
   * worker: fewer workers on it, not counting stragglers, than verification
   * wants. Tiles already started come first, so they finish before new ones
   * begin.
   */
  #assign(now: number, worker: NodeId): SchedulerAction[] {
    if (this.#verifier.caught(worker)) return [];
    const stragglerMs = this.#stragglerMs;
    for (const { spec, results } of this.#jobs.values()) {
      const working = new Map<string, number>();
      for (const lease of this.#leases.values()) {
        const key = tileKey(lease.job, lease.tile);
        if (lease.job === spec.id) working.set(key, (working.get(key) ?? 0) + (now - lease.startedAt > stragglerMs ? 0 : 1));
      }
      const open: number[] = [];
      const started: number[] = [];
      for (let tile = 0; tile < tileCount(spec); tile++) {
        const key = tileKey(spec.id, tile);
        if (results.has(tile) || this.#proposed.has(key) || this.#verifier.answered(key, worker)) continue;
        if ((working.get(key) ?? 0) >= this.#verifier.wanted(key)) continue;
        (working.has(key) || this.#verifier.results(key) > 0 ? started : open).push(tile);
      }
      if (open.length + started.length === 0) continue;
      const tile = this.#verifier.pick(started.length ? started : open);
      this.#leases.set(worker, { job: spec.id, tile, worker, startedAt: now, expiresAt: now + this.#leaseMs });
      return [{ type: "assign", worker, job: spec, tile }];
    }
    return [];
  }
}
