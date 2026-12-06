import { describe, expect, it } from "vitest";
import { parseCommand } from "../protocol/parse.js";
import { encodeValues } from "../protocol/values.js";
import { seededRandom } from "../transport/random.js";
import { Scheduler } from "./scheduler.js";
import { Verifier } from "./verify.js";

const verifier = () => new Verifier({ random: seededRandom(1) });

describe("verify", () => {
  it("verifies a tile once two distinct workers return equal results", () => {
    const v = verifier();
    expect(v.wanted("t")).toBe(2);
    expect(v.add("t", "w1", encodeValues([1, 2]))).toEqual({ type: "pending" });
    expect(v.answered("t", "w1")).toBe(true);
    expect(v.wanted("t")).toBe(1);
    expect(v.add("t", "w1", encodeValues([1, 2]))).toEqual({ type: "pending" });
    expect(v.add("t", "w2", encodeValues([1, 2]))).toEqual({ type: "verified", iterations: encodeValues([1, 2]), workers: ["w1", "w2"], rejected: [] });
    expect(v.results("t")).toBe(0);
  });

  it("asks more workers on disagreement and catches whoever disagreed with the agreed result", () => {
    const v = verifier();
    v.add("t", "liar1", encodeValues([9, 9]));
    v.add("t", "w1", encodeValues([1, 2]));
    expect(v.add("t", "liar2", encodeValues([8, 8]))).toEqual({ type: "pending" });
    expect(v.wanted("t")).toBe(1);
    expect(v.add("t", "w2", encodeValues([1, 2]))).toEqual({ type: "verified", iterations: encodeValues([1, 2]), workers: ["w1", "w2"], rejected: ["liar1", "liar2"] });
    expect(v.liars).toEqual(["liar1", "liar2"]);
    // A caught worker's results no longer count.
    v.add("u", "liar1", encodeValues([5]));
    expect(v.results("u")).toBe(0);
  });

  it("names at most 16 rejected workers, so the committed entry still parses", () => {
    const v = verifier();
    for (let n = 0; n < 17; n++) v.add("t", `liar${n}`, encodeValues([n + 10]));
    v.add("t", "w1", encodeValues([1]));
    const verdict = v.add("t", "w2", encodeValues([1]));
    if (verdict.type !== "verified") throw new Error("not verified");
    const { workers, rejected, iterations } = verdict;
    expect(rejected).toHaveLength(16);
    const parsed = parseCommand({ type: "tile-result", job: "j", tile: 0, workers, rejected, iterations });
    if (!parsed.ok) throw new Error(parsed.error);
    const scheduler = new Scheduler({ random: seededRandom(1), leaseMs: 1000 });
    const job = { id: "j", width: 1, height: 1, tileSize: 1, centerX: 0, centerY: 0, pixelSize: 1, maxIterations: 20 };
    scheduler.commit({ type: "job", job });
    expect(scheduler.commit(parsed.message)[0]).toMatchObject({ type: "tile-done", tile: 0 });
    // Every liar is caught, named in the entry or not.
    expect(v.caught("liar16")).toBe(true);
  });

  it("is defeated by colluding liars that return the same wrong result", () => {
    const v = verifier();
    v.add("t", "liar1", encodeValues([9]));
    expect(v.add("t", "liar2", encodeValues([9]))).toMatchObject({ type: "verified", iterations: encodeValues([9]) });
  });

  it("picks with the injected randomness, so the same seed picks the same", () => {
    const picks = (v: Verifier) => Array.from({ length: 8 }, () => v.pick(["a", "b", "c", "d"]));
    expect(picks(verifier())).toEqual(picks(verifier()));
    expect(new Set(picks(verifier())).size).toBeGreaterThan(1);
  });

  it("forgets unverified results on clear, but caught workers stay caught", () => {
    const v = verifier();
    v.catch(["liar"]);
    v.add("t", "w1", encodeValues([1]));
    v.clear();
    expect(v.results("t")).toBe(0);
    expect(v.caught("liar")).toBe(true);
  });
});
