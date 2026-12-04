import type { Clock } from "./clock.js";
import type { Random } from "./random.js";
import type { Endpoint, NodeId, Receive, Transport } from "./transport.js";

/** Faults applied to messages as they are sent. An omitted fault is off. */
export interface Faults {
  /** Chance from 0 to 1 that a message is lost. */
  dropRate?: number;
  /** Extra time every message takes. Order between two nodes is kept. */
  delayMs?: number;
  /** Each message waits up to this much longer, so later ones can overtake it. */
  reorderMs?: number;
}

export type TraceEvent<M> = {
  at: number;
  /** Numbers each send, to match it with its delivery or drop. */
  id: number;
  from: NodeId;
  to: NodeId;
  message: M;
} & (
  | { type: "sent" | "delivered" }
  | { type: "dropped"; reason: "fault" | "partition" | "unknown node" }
);

/** Omit "at" from each member of the union separately. */
type Untimed<E> = E extends unknown ? Omit<E, "at"> : never;

const LATENCY_MS = 1;

/**
 * An in-process network. Messages arrive when the injected clock reaches their
 * delivery time, and chance comes only from the injected random source.
 */
export class SimulatedTransport<M> implements Transport<M> {
  readonly #clock: Clock;
  readonly #random: Random;
  readonly #nodes = new Map<NodeId, Receive<M>>();
  readonly #trace: TraceEvent<M>[] = [];
  /** Latest delivery time scheduled for each sender and receiver. */
  readonly #lastArrival = new Map<string, number>();
  #faults: Faults = {};
  /** Side of the partition by node. Unlisted nodes share one more side. */
  #sides = new Map<NodeId, number>();
  #sends = 0;

  constructor({ clock, random }: { clock: Clock; random: Random }) {
    this.#clock = clock;
    this.#random = random;
  }

  get trace(): readonly TraceEvent<M>[] {
    return this.#trace;
  }

  join(id: NodeId, receive: Receive<M>): Endpoint<M> {
    if (this.#nodes.has(id)) throw new Error(`node ${id} has already joined`);
    this.#nodes.set(id, receive);
    return { send: (to, message) => this.#send(id, to, message) };
  }

  /** Replaces the current faults. `setFaults({})` turns them all off. */
  setFaults(faults: Faults): void {
    this.#faults = { ...faults };
  }

  /** Splits the network so that only nodes on the same side reach each other. */
  partition(...sides: NodeId[][]): void {
    this.#sides = new Map(sides.flatMap((ids, side) => ids.map((id) => [id, side])));
  }

  heal(): void {
    this.#sides.clear();
  }

  #send(from: NodeId, to: NodeId, message: M): void {
    // Copied so that no two nodes share an object, as on a real network.
    const sent = { id: this.#sends++, from, to, message: structuredClone(message) };
    this.#record({ ...sent, type: "sent" });
    if (!this.#reaches(from, to)) {
      this.#record({ ...sent, type: "dropped", reason: "partition" });
      return;
    }
    const { dropRate = 0, delayMs = 0, reorderMs = 0 } = this.#faults;
    if (dropRate > 0 && this.#random() < dropRate) {
      this.#record({ ...sent, type: "dropped", reason: "fault" });
      return;
    }

    const link = JSON.stringify([from, to]);
    const last = this.#lastArrival.get(link) ?? 0;
    let arrival = this.#clock.now() + LATENCY_MS + delayMs;
    if (reorderMs > 0) arrival += Math.floor(this.#random() * (reorderMs + 1));
    else arrival = Math.max(arrival, last);
    this.#lastArrival.set(link, Math.max(arrival, last));
    this.#clock.setTimer(arrival - this.#clock.now(), () => this.#deliver(sent));
  }

  #deliver(sent: { id: number; from: NodeId; to: NodeId; message: M }): void {
    const receive = this.#nodes.get(sent.to);
    // A partition that started while the message was in flight loses it.
    if (!this.#reaches(sent.from, sent.to)) {
      this.#record({ ...sent, type: "dropped", reason: "partition" });
    } else if (!receive) {
      this.#record({ ...sent, type: "dropped", reason: "unknown node" });
    } else {
      this.#record({ ...sent, type: "delivered" });
      receive(sent.from, structuredClone(sent.message));
    }
  }

  #reaches(from: NodeId, to: NodeId): boolean {
    return from === to || this.#sides.get(from) === this.#sides.get(to);
  }

  #record(event: Untimed<TraceEvent<M>>): void {
    this.#trace.push({ at: this.#clock.now(), ...event });
  }
}
