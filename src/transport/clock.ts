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

interface ScaledTimer {
  /** When it is due, in scaled time. */
  at: number;
  run: () => void;
  cancel: () => void;
}

/**
 * A clock that runs at `scale` times the speed of `base`, for slow motion:
 * at 0.5 a 100 ms timer takes 200 ms of base time, and `now` advances half as
 * fast. Changing the scale re-times pending timers, so every interval a node
 * measures on this clock stays consistent: a slower clock never fires an
 * election or lease timeout early.
 */
export class ScaledClock implements Clock {
  readonly #base: Clock;
  #scale = 1;
  /** The scaled time and base time when the scale last changed. */
  #origin: { scaled: number; base: number };
  readonly #timers = new Set<ScaledTimer>();

  constructor(base: Clock, scale = 1) {
    this.#base = base;
    this.#origin = { scaled: base.now(), base: base.now() };
    this.setScale(scale);
  }

  get scale(): number {
    return this.#scale;
  }

  now(): number {
    return this.#origin.scaled + (this.#base.now() - this.#origin.base) * this.#scale;
  }

  setTimer(delayMs: number, run: () => void): () => void {
    const timer: ScaledTimer = { at: this.now() + Math.max(0, delayMs), run, cancel: () => {} };
    this.#timers.add(timer);
    this.#arm(timer);
    return () => {
      timer.cancel();
      this.#timers.delete(timer);
    };
  }

  /** Sets the speed, greater than 0; 1 is real time. */
  setScale(scale: number): void {
    if (!(scale > 0) || !Number.isFinite(scale)) throw new RangeError(`scale must be a positive number, not ${scale}`);
    this.#origin = { scaled: this.now(), base: this.#base.now() };
    this.#scale = scale;
    for (const timer of this.#timers) {
      timer.cancel();
      this.#arm(timer);
    }
  }

  #arm(timer: ScaledTimer): void {
    timer.cancel = this.#base.setTimer((timer.at - this.now()) / this.#scale, () => {
      this.#timers.delete(timer);
      timer.run();
    });
  }
}
