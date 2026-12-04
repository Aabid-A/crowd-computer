import { describe, expect, it } from "vitest";
import { SimulatedClock } from "./clock.js";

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
