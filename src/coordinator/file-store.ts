// Raft's persistent state in a file, written so a crash leaves either the old
// state or the new one, never a mix.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { PersistentState, Store } from "../raft/store.js";

export class FileStore implements Store {
  readonly #path: string;

  constructor(path: string) {
    this.#path = path;
  }

  /** Undefined if nothing was ever saved. Throws on a file it cannot read as state. */
  load(): PersistentState | undefined {
    let text: string;
    try {
      text = readFileSync(this.#path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    let state: unknown;
    try {
      state = JSON.parse(text);
    } catch (error) {
      throw new Error(`${this.#path} is corrupt: ${(error as Error).message}`);
    }
    if (!isPersistentState(state)) throw new Error(`${this.#path} does not hold Raft state`);
    return state;
  }

  /** Returns once the new state is on disk: temp file, fsync, rename, fsync the directory. */
  save(state: PersistentState): void {
    const temp = `${this.#path}.tmp`;
    const file = openSync(temp, "w");
    try {
      writeSync(file, JSON.stringify(state));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temp, this.#path);
    const dir = openSync(dirname(this.#path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
}

function isPersistentState(value: unknown): value is PersistentState {
  if (typeof value !== "object" || value === null) return false;
  const { currentTerm, votedFor, log } = value as Record<string, unknown>;
  return (
    Number.isInteger(currentTerm) &&
    (votedFor === null || typeof votedFor === "string") &&
    Array.isArray(log) &&
    log.every(
      (entry: unknown) =>
        typeof entry === "object" && entry !== null && Number.isInteger((entry as { term?: unknown }).term),
    )
  );
}
