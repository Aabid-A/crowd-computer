/** Time as a node sees it. Nodes take a Clock instead of reading the system's. */
export interface Clock {
  now(): number;
  /** Calls `run` after `delayMs`. Returns a function that cancels the timer. */
  setTimer(delayMs: number, run: () => void): () => void;
}

interface Timer {
  at: number;
  run: () => void;
}

/** A clock that moves only when `advance` is called. */
export class SimulatedClock implements Clock {
  #now = 0;
  // In the order set, which breaks ties between timers due at the same time.
  readonly #timers = new Set<Timer>();

  now(): number {
    return this.#now;
  }

  setTimer(delayMs: number, run: () => void): () => void {
    const timer = { at: this.#now + Math.max(0, delayMs), run };
    this.#timers.add(timer);
    return () => void this.#timers.delete(timer);
  }

  /** Moves time forward by `ms`, running every timer that falls due. */
  advance(ms: number): void {
    const end = this.#now + ms;
    for (let next = this.#nextDue(end); next; next = this.#nextDue(end)) {
      this.#timers.delete(next);
      this.#now = next.at;
      next.run();
    }
    this.#now = end;
  }

  #nextDue(end: number): Timer | undefined {
    let next: Timer | undefined;
    for (const timer of this.#timers) {
      if (timer.at <= end && (!next || timer.at < next.at)) next = timer;
    }
    return next;
  }
}
