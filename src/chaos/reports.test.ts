import { describe, expect, it } from "vitest";
import { SimulatedClock } from "../transport/clock.js";
import { NodeReports } from "./reports.js";
import { NodeSlots } from "./slots.js";

interface Fake {
  name: string;
}

describe("node reports", () => {
  it("drops a killed coordinator's last report, whichever exit handler runs first", () => {
    const nodes = new NodeSlots<Fake>({ start: (name) => ({ name }), clock: new SimulatedClock(), restartAfterMs: 2000 });
    const reports = new NodeReports<Fake, string>();
    const c = nodes.start("c")!;
    reports.set("c", c, "leader in term 2");
    // scripts/cluster.ts frees the slot before it forgets the report: the kill
    // left c's old "leader" report behind, so the dashboard showed a dead
    // coordinator as a cut-off leader with Kill in place of Restart.
    nodes.hold("c");
    nodes.exited("c", c, { restart: true });
    reports.exited("c", c);
    expect(Object.fromEntries(reports.entries())).toEqual({});
  });

  it("keeps the report of a newer process when an old one's exit arrives late", () => {
    const reports = new NodeReports<Fake, string>();
    const old = { name: "a" };
    const fresh = { name: "a" };
    reports.set("a", old, "follower in term 1");
    reports.set("a", fresh, "follower in term 3");
    reports.exited("a", old);
    expect(Object.fromEntries(reports.entries())).toEqual({ a: "follower in term 3" });
  });
});
