import { describe, expect, it } from "vitest";
import { Membership } from "./membership.js";

describe("membership", () => {
  it("counts a worker as joined on its first heartbeat and gone after the timeout", () => {
    const members = new Membership({ timeoutMs: 1000 });
    expect(members.heartbeat(0, "w1")).toBe(true);
    expect(members.heartbeat(400, "w1")).toBe(false);
    members.heartbeat(600, "w2");
    expect(members.deadline).toBe(1400);
    expect(members.expire(1399)).toEqual([]);
    expect(members.expire(1400)).toEqual(["w1"]);
    expect(members.workers).toEqual(["w2"]);
    members.clear();
    expect(members.deadline).toBeUndefined();
  });
});
