// One slot per node the cluster supervisor runs: at most one live process for
// each, an auto-restart after a crash that a restart command cancels, and
// nodes killed by a command left down until restarted. The process and the
// clock are passed in, so this is tested without forking anything.
import type { Clock } from "../transport/clock.js";

interface Slot<P> {
  process: P | undefined;
  /** Cancels a pending auto-restart. */
  cancelRestart: (() => void) | undefined;
  /** Killed by a command: no auto-restart. */
  held: boolean;
}

export type SlotReply = { ok: true } | { ok: false; error: string };

export class NodeSlots<P> {
  readonly #slots = new Map<string, Slot<P>>();
  readonly #options: { start: (name: string) => P; clock: Clock; restartAfterMs: number };

  constructor(options: { start: (name: string) => P; clock: Clock; restartAfterMs: number }) {
    this.#options = options;
  }

  /** The node's running process, if any. */
  live(name: string): P | undefined {
    return this.#slots.get(name)?.process;
  }

  /** Every node ever started, in order. */
  names(): string[] {
    return [...this.#slots.keys()];
  }

  /** Nodes with no running process. */
  down(): string[] {
    return this.names().filter((name) => !this.live(name));
  }

  /** Starts the node unless a copy is running; cancels any pending auto-restart. Returns the new process. */
  start(name: string): P | undefined {
    const slot = this.#slots.get(name) ?? { process: undefined, cancelRestart: undefined, held: false };
    this.#slots.set(name, slot);
    slot.cancelRestart?.();
    slot.cancelRestart = undefined;
    if (slot.process) return undefined;
    slot.held = false;
    slot.process = this.#options.start(name);
    return slot.process;
  }

  /** Marks the node as killed by a command, so its exit does not restart it. */
  hold(name: string): void {
    const slot = this.#slots.get(name);
    if (slot) slot.held = true;
  }

  /** Whether the node was killed by a command and waits for a restart. */
  held(name: string): boolean {
    return this.#slots.get(name)?.held ?? false;
  }

  /** A process exited. Only the live copy counts; `restart` asks for an auto-restart unless the node is held. */
  exited(name: string, process: P, { restart }: { restart: boolean }): void {
    const slot = this.#slots.get(name);
    if (!slot || slot.process !== process) return;
    slot.process = undefined;
    if (!restart || slot.held) return;
    slot.cancelRestart = this.#options.clock.setTimer(this.#options.restartAfterMs, () => {
      slot.cancelRestart = undefined;
      this.start(name);
    });
  }

  /** The restart command: starts a down node now, in place of any pending auto-restart. */
  restart(name: string): SlotReply {
    if (!this.#slots.has(name)) return { ok: false, error: `${name} is not a node this cluster started` };
    if (this.live(name)) return { ok: false, error: `${name} is running; kill it first` };
    this.start(name);
    return { ok: true };
  }
}
