import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersistentState } from "../raft/store.js";
import { FileStore } from "./file-store.js";

describe("FileStore", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "file-store-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("loads nothing before the first save", () => {
    expect(new FileStore(join(dir, "a.json")).load()).toBeUndefined();
  });

  it("loads what was saved, from a new instance, and keeps its own copy", () => {
    const path = join(dir, "a.json");
    const state: PersistentState = { currentTerm: 3, votedFor: "b", log: [{ term: 2, command: { x: 1 } }] };
    new FileStore(path).save(state);
    state.log.push({ term: 3, command: null });
    expect(new FileStore(path).load()).toEqual({
      currentTerm: 3,
      votedFor: "b",
      log: [{ term: 2, command: { x: 1 } }],
    });
  });

  it("replaces the file whole and leaves no temp file behind", () => {
    const path = join(dir, "a.json");
    const store = new FileStore(path);
    store.save({ currentTerm: 1, votedFor: null, log: [] });
    store.save({ currentTerm: 2, votedFor: "a", log: [] });
    expect(store.load()).toEqual({ currentTerm: 2, votedFor: "a", log: [] });
    expect(readdirSync(dir)).toEqual(["a.json"]);
  });

  it("ignores a half-written temp file from a crash during save", () => {
    const path = join(dir, "a.json");
    new FileStore(path).save({ currentTerm: 4, votedFor: null, log: [] });
    writeFileSync(`${path}.tmp`, '{"currentTerm": 9, "vo');
    expect(new FileStore(path).load()).toEqual({ currentTerm: 4, votedFor: null, log: [] });
  });

  it("fails loudly on a corrupt file instead of starting empty", () => {
    const path = join(dir, "a.json");
    writeFileSync(path, '{"currentTerm": 9, "vo');
    expect(() => new FileStore(path).load()).toThrow(/a\.json/);
    writeFileSync(path, JSON.stringify({ currentTerm: "9", votedFor: null, log: [] }));
    expect(() => new FileStore(path).load()).toThrow(/a\.json/);
  });
});
