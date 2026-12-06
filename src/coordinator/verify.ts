// Double-checks untrusted tile results. Pure: randomness is passed in.
//
// A tile is verified once two distinct workers return byte-equal results; on
// disagreement more workers are asked until two agree. Workers whose results
// differ from the agreed one are caught and get no more tiles.
//
// This assumes most workers are honest. Liars that return the same wrong
// result agree with each other and can get a wrong tile verified: this
// catches independent liars, not colluding ones.
//
// Results waiting for a match live on the leader only. A new leader loses
// them and asks again, which is safe: only verified results reach the log.
import { LIMITS } from "../protocol/parse.js";
import type { Random } from "../transport/random.js";
import type { NodeId } from "../transport/transport.js";

export type Verdict =
  | { type: "verified"; iterations: string; workers: NodeId[]; rejected: NodeId[] }
  | { type: "pending" };

/** Results that must agree before a tile is verified. */
export const AGREEING_RESULTS = 2;

export class Verifier {
  readonly #random: Random;
  /** Unverified results by tile key, then by worker. */
  readonly #pending = new Map<string, Map<NodeId, string>>();
  readonly #caught = new Set<NodeId>();

  constructor({ random }: { random: Random }) {
    this.#random = random;
  }

  /** Adds `worker`'s result for a tile. A caught worker's result is ignored. */
  add(tile: string, worker: NodeId, iterations: string): Verdict {
    if (this.#caught.has(worker)) return { type: "pending" };
    const results = this.#pending.get(tile) ?? new Map<NodeId, string>();
    this.#pending.set(tile, results.set(worker, iterations));
    const groups = new Map<string, NodeId[]>();
    // Results are compared as text: equal values encode to equal text, and a
    // worker sending odd padding bits only gets its own result rejected.
    for (const [from, values] of results) groups.set(values, [...(groups.get(values) ?? []), from]);
    const agreed = [...groups.values()].find((workers) => workers.length >= AGREEING_RESULTS);
    if (!agreed) return { type: "pending" };
    const rejected = [...results.keys()].filter((from) => !agreed.includes(from));
    this.#pending.delete(tile);
    this.catch(rejected);
    // All are caught, but the log entry names only as many as the protocol allows, in arrival order.
    const named = rejected.slice(0, LIMITS.workersPerTile);
    return { type: "verified", iterations: results.get(agreed[0]!)!, workers: agreed, rejected: named };
  }

  /** Whether `worker` has an unverified result for the tile. */
  answered(tile: string, worker: NodeId): boolean {
    return this.#pending.get(tile)?.has(worker) ?? false;
  }

  /** How many unverified results the tile has. */
  results(tile: string): number {
    return this.#pending.get(tile)?.size ?? 0;
  }

  /** How many workers should be working on the tile at once: two at first, then one more at a time. */
  wanted(tile: string): number {
    return Math.max(1, AGREEING_RESULTS - this.results(tile));
  }

  /** Picks the tile a worker computes or double-checks, at random so a worker cannot choose what it checks. */
  pick<T>(options: readonly T[]): T {
    return options[Math.floor(this.#random() * options.length)]!;
  }

  /** Marks workers as caught lying. */
  catch(workers: readonly NodeId[]): void {
    for (const worker of workers) this.#caught.add(worker);
  }

  caught(worker: NodeId): boolean {
    return this.#caught.has(worker);
  }

  get liars(): NodeId[] {
    return [...this.#caught];
  }

  /** Drops a tile's unverified results. */
  forget(tile: string): void {
    this.#pending.delete(tile);
  }

  /** Drops every unverified result, as when this coordinator stops leading. Caught workers stay caught. */
  clear(): void {
    this.#pending.clear();
  }
}
