// Where a coordinator keeps the Raft state that must survive a restart.
import type { LogEntry } from "../protocol/messages.js";
import type { NodeId } from "../transport/transport.js";

/** Figure 2's persistent state. Everything else is rebuilt after a restart. */
export interface PersistentState {
  currentTerm: number;
  votedFor: NodeId | null;
  log: LogEntry[];
}

/**
 * Raft saves to a store before it sends anything that depends on the state,
 * and loads from it when constructed. `save` must not return until the state
 * would survive a crash, and must copy the state, which Raft goes on changing.
 */
export interface Store {
  load(): PersistentState | undefined;
  save(state: PersistentState): void;
}

/** A store in memory: it survives a simulated crash, not a real one. */
export class MemoryStore implements Store {
  #state: PersistentState | undefined;

  load(): PersistentState | undefined {
    return this.#state && structuredClone(this.#state);
  }

  save(state: PersistentState): void {
    this.#state = structuredClone(state);
  }
}
