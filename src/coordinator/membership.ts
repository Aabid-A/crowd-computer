// Which workers are alive, from their heartbeats. Pure: the caller passes the time.
import type { NodeId } from "../transport/transport.js";

export class Membership {
  readonly #timeoutMs: number;
  /** When each worker was last heard from. */
  readonly #lastHeard = new Map<NodeId, number>();

  constructor({ timeoutMs }: { timeoutMs: number }) {
    this.#timeoutMs = timeoutMs;
  }

  /** Records a heartbeat. Returns true if the worker has just joined. */
  heartbeat(now: number, worker: NodeId): boolean {
    const joined = !this.#lastHeard.has(worker);
    this.#lastHeard.set(worker, now);
    return joined;
  }

  /** Removes and returns the workers not heard from within the timeout. */
  expire(now: number): NodeId[] {
    const left = [...this.#lastHeard].filter(([, at]) => now - at >= this.#timeoutMs).map(([worker]) => worker);
    for (const worker of left) this.#lastHeard.delete(worker);
    return left;
  }

  /** When the next worker times out, or undefined with no workers. */
  get deadline(): number | undefined {
    const times = [...this.#lastHeard.values()];
    return times.length ? Math.min(...times) + this.#timeoutMs : undefined;
  }

  /** When each live worker was last heard from. */
  get lastHeard(): ReadonlyMap<NodeId, number> {
    return this.#lastHeard;
  }

  get workers(): NodeId[] {
    return [...this.#lastHeard.keys()];
  }

  /** Forgets every worker, as when this coordinator stops leading. */
  clear(): void {
    this.#lastHeard.clear();
  }
}
