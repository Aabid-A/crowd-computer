import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startCoordinator, type Coordinator } from "./node.js";

const IDS = ["a", "b", "c"];

/** Ports the OS reports free right now. */
async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createServer());
  const ports = await Promise.all(
    servers.map(
      (server) =>
        new Promise<number>((resolve) =>
          server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
        ),
    ),
  );
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

async function waitFor<T>(what: string, find: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("coordinators over WebSockets", () => {
  let dataDir: string;
  let addresses: Record<string, string>;
  const running = new Map<string, Coordinator>();

  const start = (id: string) => running.set(id, startCoordinator({ id, addresses, dataDir }));
  const stop = async (id: string) => {
    await running.get(id)?.stop();
    running.delete(id);
  };
  /** The one leader every running coordinator agrees on. */
  const agreedLeader = () => {
    const statuses = [...running.values()].map((coordinator) => coordinator.status());
    const leaders = statuses.filter((status) => status.role === "leader");
    if (leaders.length !== 1) return undefined;
    const leader = leaders[0]!;
    const agreed = statuses.every((status) => status.leaderId === leader.id && status.term === leader.term);
    return agreed ? leader : undefined;
  };

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "cluster-"));
    const ports = await freePorts(IDS.length);
    addresses = Object.fromEntries(IDS.map((id, i) => [id, `ws://127.0.0.1:${ports[i]}`]));
  });
  afterEach(async () => {
    await Promise.all([...running.keys()].map(stop));
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("elects a leader, elects another when it stops, and restarts a coordinator from its file", async () => {
    IDS.forEach(start);
    const first = await waitFor("a leader", agreedLeader);
    expect(running.get(first.id)!.accept({ note: "kept across restarts" })).toBe(true);
    await waitFor("the log entry to commit everywhere", () =>
      [...running.values()].every((coordinator) => coordinator.status().commitIndex === 1) || undefined,
    );

    await stop(first.id);
    const second = await waitFor("a new leader", agreedLeader);
    expect(second.id).not.toBe(first.id);
    expect(second.term).toBeGreaterThan(first.term);

    start(first.id);
    const restarted = running.get(first.id)!.status();
    expect(restarted.term).toBeGreaterThanOrEqual(first.term);
    expect(restarted.log).toEqual([{ term: first.term, command: { note: "kept across restarts" } }]);
    const rejoined = await waitFor("the restarted coordinator to follow", () => {
      const status = running.get(first.id)!.status();
      return status.role === "follower" && status.leaderId === second.id ? status : undefined;
    });
    expect(rejoined.term).toBe(second.term);
  });

  it("drops messages whose sender does not match the connection, and connections from unknown ids", async () => {
    start("a");
    const wrongFrom = new WebSocket(addresses.a!);
    const unknown = new WebSocket(addresses.a!);
    await Promise.all([wrongFrom, unknown].map((ws) => new Promise((resolve) => ws.once("open", resolve))));
    // Claims to be b on the connection, then sends a vote request from c in a huge term.
    wrongFrom.send(JSON.stringify({ hello: "b" }));
    wrongFrom.send(
      JSON.stringify({ type: "vote-request", term: 99, from: "c", lastLogIndex: 0, lastLogTerm: 0 }),
    );
    unknown.send(JSON.stringify({ hello: "z" }));
    unknown.send(JSON.stringify({ type: "vote-request", term: 98, from: "z", lastLogIndex: 0, lastLogTerm: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(running.get("a")!.status().term).toBeLessThan(98);
    wrongFrom.close();
    unknown.close();
  });
});
