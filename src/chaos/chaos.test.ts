import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PartitionFilter, parseChaosArgs, parseChaosCommand, type ChaosCommand } from "./command.js";
import { sendControl, serveControl } from "./control.js";

describe("chaos commands", () => {
  it("parses each command from the command line", () => {
    expect(parseChaosArgs(["kill", "a"])).toEqual({ ok: true, value: { type: "kill", node: "a" } });
    expect(parseChaosArgs(["slow", "worker-1", "3000"])).toEqual({ ok: true, value: { type: "slow", worker: "worker-1", ms: 3000 } });
    expect(parseChaosArgs(["lie", "worker-2"])).toEqual({ ok: true, value: { type: "lie", worker: "worker-2", on: true } });
    expect(parseChaosArgs(["lie", "worker-2", "off"])).toEqual({ ok: true, value: { type: "lie", worker: "worker-2", on: false } });
    expect(parseChaosArgs(["partition", "a|b,c,worker-1"])).toEqual({
      ok: true,
      value: { type: "partition", groups: [["a"], ["b", "c", "worker-1"]] },
    });
    expect(parseChaosArgs(["heal"])).toEqual({ ok: true, value: { type: "heal" } });
    expect(parseChaosArgs(["speed", "0.25"])).toEqual({ ok: true, value: { type: "speed", scale: 0.25 } });
    expect(parseChaosCommand({ type: "speed", scale: 1 })).toEqual({ ok: true, value: { type: "speed", scale: 1 } });
    expect(parseChaosArgs(["status"])).toEqual({ ok: true, value: { type: "status" } });
    expect(parseChaosArgs(["restart", "worker-2"])).toEqual({ ok: true, value: { type: "restart", node: "worker-2" } });
    expect(parseChaosArgs(["add-worker"])).toEqual({ ok: true, value: { type: "add-worker" } });
    expect(parseChaosArgs(["new-job"])).toEqual({ ok: true, value: { type: "new-job" } });
    expect(parseChaosCommand({ type: "restart", node: "a" })).toEqual({ ok: true, value: { type: "restart", node: "a" } });
    expect(parseChaosCommand({ type: "new-job" })).toEqual({ ok: true, value: { type: "new-job" } });
    for (const bad of [["restart"], ["restart", "a b"], ["add-worker", "x"], ["new-job", "9"]]) expect(parseChaosArgs(bad).ok, bad.join(" ")).toBe(false);
    expect(parseChaosCommand({ type: "restart", node: 7 }).ok).toBe(false);
  });

  it("rejects malformed commands", () => {
    for (const args of [[], ["explode"], ["kill"], ["kill", "a", "b"], ["slow", "w", "-1"], ["slow", "w", "fast"], ["lie", "w", "maybe"],
      ["partition", "a"], ["partition", "a|"], ["partition", "a|a"], ["partition", "a|b c"], ["heal", "now"], ["kill", "../x"],
      ["speed"], ["speed", "0"], ["speed", "0.05"], ["speed", "2"], ["speed", "slow"], ["speed", "0.5", "1"]]) {
      expect(parseChaosArgs(args).ok, args.join(" ")).toBe(false);
    }
  });

  it("checks commands decoded from JSON the same way", () => {
    const command: ChaosCommand = { type: "partition", groups: [["a"], ["b", "c"]] };
    expect(parseChaosCommand(command)).toEqual({ ok: true, value: command });
    expect(parseChaosCommand({ type: "partition", groups: [["a,b"], ["c"]] }).ok).toBe(false);
    expect(parseChaosCommand({ type: "lie", worker: "w", on: "yes" }).ok).toBe(false);
    expect(parseChaosCommand(null).ok).toBe(false);
    for (const missing of [{ type: "kill" }, { type: "kill", node: 7 }, { type: "slow", ms: 10 }, { type: "lie", on: true }]) {
      expect(parseChaosCommand(missing).ok, JSON.stringify(missing)).toBe(false);
    }
  });

  it("cuts traffic only between nodes in different groups", () => {
    const filter = new PartitionFilter();
    filter.set([["a"], ["b", "worker-1"]]);
    expect(filter.reaches("a", "b")).toBe(false);
    expect(filter.reaches("worker-1", "a")).toBe(false);
    expect(filter.reaches("b", "worker-1")).toBe(true);
    expect(filter.reaches("c", "a")).toBe(true);
    filter.heal();
    expect(filter.reaches("a", "b")).toBe(true);
  });
});

describe("control socket", () => {
  it("is open to this user only and answers each command in order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cc-control-"));
    const path = join(dir, "control.sock");
    const seen: ChaosCommand[] = [];
    const server = await serveControl(path, async (command) => {
      seen.push(command);
      return { ok: true, did: `did ${command.type}` };
    });
    try {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(await sendControl(path, { type: "kill", node: "a" })).toEqual({ ok: true, did: "did kill" });
      expect(await sendControl(path, { type: "slow", worker: "w", ms: -5 })).toMatchObject({ ok: false });
      expect(seen).toEqual([{ type: "kill", node: "a" }]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
