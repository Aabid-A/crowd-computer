import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startCoordinator, type Coordinator } from "./node.js";

const IDS = ["a", "b", "c"];
const TOKEN = "test-cluster-token";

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

  const start = (id: string) => running.set(id, startCoordinator({ id, addresses, dataDir, token: TOKEN }));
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

  /** A raw connection to `id`'s listener, open and ready to send. */
  const connect = async (id: string) => {
    const socket = new WebSocket(addresses[id]!);
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("open", resolve));
    return socket;
  };
  const voteRequest = (from: string, term: number) =>
    JSON.stringify({ type: "vote-request", term, from, lastLogIndex: 0, lastLogTerm: 0 });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("ignores a connection that names a real coordinator without the cluster's token", async () => {
    start("a");
    const missing = await connect("a");
    const wrong = await connect("a");
    missing.send(JSON.stringify({ hello: "b" }));
    missing.send(voteRequest("b", 500));
    wrong.send(JSON.stringify({ hello: "c", token: "not-the-token" }));
    wrong.send(voteRequest("c", 400));
    await settle();
    expect(running.get("a")!.status().term).toBeLessThan(400);
  });

  it("drops messages whose sender does not match the connection, and connections from unknown ids", async () => {
    start("a");
    const wrongFrom = await connect("a");
    const unknown = await connect("a");
    wrongFrom.send(JSON.stringify({ hello: "b", token: TOKEN }));
    wrongFrom.send(voteRequest("c", 99));
    unknown.send(JSON.stringify({ hello: "z", token: TOKEN }));
    unknown.send(voteRequest("z", 98));
    await settle();
    expect(running.get("a")!.status().term).toBeLessThan(98);
  });

  it("closes a connection that sends an oversize frame and keeps listening", async () => {
    start("a");
    const big = await connect("a");
    const closed = new Promise<number>((resolve) => big.once("close", resolve));
    big.send("x".repeat(2 * 1024 * 1024));
    expect(await closed).toBe(1009);
    const next = await connect("a");
    next.send(JSON.stringify({ hello: "b", token: TOKEN }));
    next.send(voteRequest("b", 50));
    await waitFor("a to take the term from b", () => (running.get("a")!.status().term === 50 ? true : undefined));
  });
});
