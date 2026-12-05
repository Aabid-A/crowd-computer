import { describe, expect, it } from "vitest";
import { seededRandom } from "../transport/random.js";
import { Verifier } from "./verify.js";

const verifier = () => new Verifier({ random: seededRandom(1) });

describe("verify", () => {
  it("verifies a tile once two distinct workers return equal results", () => {
    const v = verifier();
    expect(v.wanted("t")).toBe(2);
    expect(v.add("t", "w1", [1, 2])).toEqual({ type: "pending" });
    expect(v.answered("t", "w1")).toBe(true);
    expect(v.wanted("t")).toBe(1);
    expect(v.add("t", "w1", [1, 2])).toEqual({ type: "pending" });
    expect(v.add("t", "w2", [1, 2])).toEqual({ type: "verified", iterations: [1, 2], workers: ["w1", "w2"], rejected: [] });
    expect(v.results("t")).toBe(0);
  });

  it("asks more workers on disagreement and catches whoever disagreed with the agreed result", () => {
    const v = verifier();
    v.add("t", "liar1", [9, 9]);
    v.add("t", "w1", [1, 2]);
    expect(v.add("t", "liar2", [8, 8])).toEqual({ type: "pending" });
    expect(v.wanted("t")).toBe(1);
    expect(v.add("t", "w2", [1, 2])).toEqual({ type: "verified", iterations: [1, 2], workers: ["w1", "w2"], rejected: ["liar1", "liar2"] });
    expect(v.liars).toEqual(["liar1", "liar2"]);
    // A caught worker's results no longer count.
    v.add("u", "liar1", [5]);
    expect(v.results("u")).toBe(0);
  });

  it("is defeated by colluding liars that return the same wrong result", () => {
    const v = verifier();
    v.add("t", "liar1", [9]);
    expect(v.add("t", "liar2", [9])).toMatchObject({ type: "verified", iterations: [9] });
  });

  it("picks with the injected randomness, so the same seed picks the same", () => {
    const picks = (v: Verifier) => Array.from({ length: 8 }, () => v.pick(["a", "b", "c", "d"]));
    expect(picks(verifier())).toEqual(picks(verifier()));
    expect(new Set(picks(verifier())).size).toBeGreaterThan(1);
  });

  it("forgets unverified results on clear, but caught workers stay caught", () => {
    const v = verifier();
    v.catch(["liar"]);
    v.add("t", "w1", [1]);
    v.clear();
    expect(v.results("t")).toBe(0);
    expect(v.caught("liar")).toBe(true);
  });
});
