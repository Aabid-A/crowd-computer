import { describe, expect, it } from "vitest";
import { seededRandom } from "../transport/random.js";
import { Raft } from "./raft.js";
import { MemoryStore } from "./store.js";
import { COORDINATORS, simulateCluster } from "./simulation.js";

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);

function expectOneLeaderPerTerm(leadersByTerm: Map<number, Set<string>>) {
  for (const [term, leaders] of leadersByTerm) {
    expect({ term, leaders: [...leaders] }).toEqual({ term, leaders: [expect.any(String)] });
  }
}

function electedCluster(seed: number) {
  const cluster = simulateCluster(seed);
  cluster.clock.advance(1000);
  const [leader] = cluster.leaders();
  return { ...cluster, leader: leader! };
}

describe("Raft election", () => {
  it.each(SEEDS)("elects one leader that every coordinator follows (seed %i)", (seed) => {
    const { rafts, leaders, leadersByTerm } = electedCluster(seed);

    expect(leaders()).toHaveLength(1);
    const [leader] = leaders();
    for (const raft of rafts.values()) {
      expect(raft.currentTerm).toBe(leader!.currentTerm);
      expect(raft.leaderId).toBe(leader!.id);
    }
    expectOneLeaderPerTerm(leadersByTerm);
  });

  it.each(SEEDS)("never has two leaders in a term with lost and reordered messages (seed %i)", (seed) => {
    const { clock, transport, leadersByTerm } = simulateCluster(seed);
    transport.setFaults({ dropRate: 0.3, reorderMs: 40 });

    clock.advance(10_000);

    expect(leadersByTerm.size).toBeGreaterThan(0);
    expectOneLeaderPerTerm(leadersByTerm);
  });

  it.each(SEEDS)("elects a new leader after the leader crashes (seed %i)", (seed) => {
    const { clock, crash, leader, leaders, leadersByTerm } = electedCluster(seed);
    const oldTerm = leader.currentTerm;

    crash(leader.id);
    clock.advance(1000);

    const [next] = leaders();
    expect(leaders()).toHaveLength(1);
    expect(next!.id).not.toBe(leader.id);
    expect(next!.currentTerm).toBeGreaterThan(oldTerm);
    expectOneLeaderPerTerm(leadersByTerm);
  });

  it.each(SEEDS)("a crashed coordinator sends nothing after the crash (seed %i)", (seed) => {
    const { clock, transport, crash, leader } = electedCluster(seed);
    const crashedAt = clock.now();

    crash(leader.id);
    clock.advance(1000);

    const late = transport.trace.filter(
      (event) => event.type === "sent" && event.from === leader.id && event.at >= crashedAt,
    );
    expect(late).toEqual([]);
  });

  it.each(SEEDS)("elects a new leader when the leader is partitioned away (seed %i)", (seed) => {
    const { clock, transport, rafts, leader, leaders, leadersByTerm } = electedCluster(seed);
    const others = COORDINATORS.filter((id) => id !== leader.id);

    transport.partition([leader.id], others);
    clock.advance(1000);

    const majority = leaders().filter((raft) => raft.id !== leader.id);
    expect(majority).toHaveLength(1);
    expect(majority[0]!.currentTerm).toBeGreaterThan(leader.currentTerm);

    transport.heal();
    clock.advance(1000);

    expect(leaders()).toHaveLength(1);
    expect(leader.role).toBe("follower");
    for (const raft of rafts.values()) expect(raft.leaderId).toBe(leaders()[0]!.id);
    expectOneLeaderPerTerm(leadersByTerm);
  });

  it("replays identically from the same seed", () => {
    const run = () => {
      const { clock, transport } = simulateCluster(7);
      transport.setFaults({ dropRate: 0.2, reorderMs: 20 });
      clock.advance(3000);
      return transport.trace;
    };

    expect(run()).toEqual(run());
  });
});

describe("Raft messages", () => {
  const raft = () => new Raft({ id: "a", coordinators: COORDINATORS, random: seededRandom(1), store: new MemoryStore(), now: 0 });

  it("ignores a message from an unknown id", () => {
    const node = raft();

    const out = node.receive(0, { type: "vote-request", term: 5, from: "z", lastLogIndex: 0, lastLogTerm: 0 });

    expect(out).toEqual([]);
    expect(node.currentTerm).toBe(0);
  });

  it("refuses a vote to a candidate whose log is behind", () => {
    const node = raft();
    node.receive(0, {
      type: "append-entries-request",
      term: 1,
      from: "b",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [{ term: 1, command: null }],
      leaderCommit: 0,
    });

    const out = node.receive(0, { type: "vote-request", term: 2, from: "c", lastLogIndex: 0, lastLogTerm: 0 });

    expect(out).toEqual([
      { to: "c", message: { type: "vote-reply", term: 2, from: "a", voteGranted: false } },
    ]);
    expect(node.votedFor).toBeNull();
  });

  it("votes once per term", () => {
    const node = raft();
    const ask = (from: string) =>
      node.receive(0, { type: "vote-request", term: 1, from, lastLogIndex: 0, lastLogTerm: 0 });

    expect(ask("b")[0]!.message).toMatchObject({ voteGranted: true });
    expect(ask("c")[0]!.message).toMatchObject({ voteGranted: false });
    expect(ask("b")[0]!.message).toMatchObject({ voteGranted: true });
  });

  it("steps down when it sees a higher term", () => {
    const { leader } = electedCluster(1);

    leader.receive(0, { type: "vote-reply", term: leader.currentTerm + 1, from: "b", voteGranted: false });

    expect(leader.role).toBe("follower");
    expect(leader.votedFor).toBeNull();
  });
});
