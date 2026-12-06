import { describe, expect, it } from "vitest";
import { ScaledClock, SimulatedClock } from "./clock.js";

describe("SimulatedClock", () => {
  it("runs due timers in time order, then in the order they were set", () => {
    const clock = new SimulatedClock();
    const ran: string[] = [];
    const note = (name: string) => () => ran.push(`${name}@${clock.now()}`);
    clock.setTimer(20, note("late"));
    clock.setTimer(10, note("first"));
    clock.setTimer(10, () => {
      note("second")();
      clock.setTimer(5, note("nested"));
    });
    clock.setTimer(31, note("not due"));

    clock.advance(30);

    expect(ran).toEqual(["first@10", "second@10", "nested@15", "late@20"]);
    expect(clock.now()).toBe(30);
  });

  it("does not run a cancelled timer", () => {
    const clock = new SimulatedClock();
    let ran = false;
    const cancel = clock.setTimer(1, () => (ran = true));
    cancel();

    clock.advance(10);

    expect(ran).toBe(false);
  });
});

describe("ScaledClock", () => {
  it("runs slower than its base clock, timers included", () => {
    const base = new SimulatedClock();
    const clock = new ScaledClock(base, 0.5);
    const ran: number[] = [];
    clock.setTimer(100, () => ran.push(base.now()));

    base.advance(150);
    expect(clock.now()).toBe(75);
    expect(ran).toEqual([]);
    base.advance(50);
    expect(ran).toEqual([200]);
    expect(clock.now()).toBe(100);
  });

  it("re-times pending timers when the scale changes, so no interval ends early", () => {
    const base = new SimulatedClock();
    const clock = new ScaledClock(base);
    const ran: number[] = [];
    clock.setTimer(100, () => ran.push(clock.now()));
    base.advance(40);
    // 60 ms of scaled time are left; at 0.1 they take 600 ms of base time.
    clock.setScale(0.1);
    base.advance(599);
    expect(ran).toEqual([]);
    base.advance(1);
    expect(ran).toEqual([100]);
    expect(base.now()).toBe(640);
  });

  it("cancels timers and rejects a scale that is not positive", () => {
    const base = new SimulatedClock();
    const clock = new ScaledClock(base);
    let ran = false;
    const cancel = clock.setTimer(10, () => (ran = true));
    cancel();
    clock.setScale(0.5);
    base.advance(100);
    expect(ran).toBe(false);
    expect(() => clock.setScale(0)).toThrow(RangeError);
    expect(() => clock.setScale(Number.NaN)).toThrow(RangeError);
  });

  it("switches at an agreed base instant, and a later change replaces one still waiting", () => {
    const base = new SimulatedClock();
    const clock = new ScaledClock(base);
    clock.setScale(0.5, 100);
    base.advance(100);
    expect(clock.now()).toBe(100);
    clock.setScale(0.1, 300);
    clock.setScale(0.25, 200);
    base.advance(100);
    expect(clock.scale).toBe(0.25);
    base.advance(200);
    expect(clock.scale).toBe(0.25);
    expect(clock.now()).toBe(100 + 50 + 50);
    // An instant already past applies at once.
    clock.setScale(1, 0);
    expect(clock.scale).toBe(1);
  });

  it("shows a timer its due time even when base-time rounding falls short", () => {
    const base = new SimulatedClock();
    const clock = new ScaledClock(base);
    base.advance(5000.123);
    clock.setScale(0.3);
    const seen: number[] = [];
    const due = clock.now() + 77.7;
    clock.setTimer(due - clock.now(), () => seen.push(clock.now()));
    base.advance(1000);
    expect(seen[0]).toBeGreaterThanOrEqual(due);
  });
});
