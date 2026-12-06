import { describe, expect, it } from "vitest";
import { SimulatedClock } from "../transport/clock.js";
import { NodeSlots } from "./slots.js";

/** A stand-in for a forked process. */
interface Fake {
  name: string;
  copy: number;
}

function slots() {
  const clock = new SimulatedClock();
  const started: Fake[] = [];
  const nodes = new NodeSlots<Fake>({
    start: (name) => {
      const fake = { name, copy: started.length + 1 };
      started.push(fake);
      return fake;
    },
    clock,
    restartAfterMs: 2000,
  });
  return { clock, started, nodes };
}

describe("node slots", () => {
  it("restarts a crashed node once, after the delay", () => {
    const { clock, started, nodes } = slots();
    const first = nodes.start("c")!;
    nodes.exited("c", first, { restart: true });
    expect(nodes.live("c")).toBeUndefined();
    clock.advance(2000);
    expect(started).toHaveLength(2);
    expect(nodes.live("c")).toBe(started[1]);
  });

  it("a restart command in the auto-restart window starts one copy and cancels the timer", () => {
    const { clock, started, nodes } = slots();
    nodes.exited("c", nodes.start("c")!, { restart: true });
    clock.advance(500);
    expect(nodes.restart("c")).toEqual({ ok: true });
    clock.advance(5000);
    expect(started).toHaveLength(2);
    expect(nodes.live("c")).toBe(started[1]);
    // The live copy is still reachable, and a second restart is refused.
    expect(nodes.restart("c")).toEqual({ ok: false, error: "c is running; kill it first" });
    expect(started).toHaveLength(2);
  });

  it("ignores the exit of a copy that is not the live one", () => {
    const { started, nodes } = slots();
    const first = nodes.start("c")!;
    nodes.exited("c", first, { restart: false });
    const second = nodes.start("c")!;
    nodes.exited("c", first, { restart: true });
    expect(nodes.live("c")).toBe(second);
    expect(started).toHaveLength(2);
  });

  it("never starts a second copy while one runs, and leaves a killed node down until restarted", () => {
    const { clock, started, nodes } = slots();
    const first = nodes.start("w")!;
    expect(nodes.start("w")).toBeUndefined();
    nodes.hold("w");
    nodes.exited("w", first, { restart: true });
    clock.advance(10_000);
    expect(started).toHaveLength(1);
    expect(nodes.down()).toEqual(["w"]);
    expect(nodes.restart("w")).toEqual({ ok: true });
    expect(nodes.down()).toEqual([]);
    expect(nodes.restart("nope")).toEqual({ ok: false, error: "nope is not a node this cluster started" });
  });
});
