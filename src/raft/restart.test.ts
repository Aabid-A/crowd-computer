import { describe, expect, it } from "vitest";
import type { VoteRequest } from "../protocol/messages.js";
import { seededRandom } from "../transport/random.js";
import { Raft } from "./raft.js";
import { SafetyChecker, type CoordinatorView } from "./safety.js";
import { COORDINATORS, simulateCluster } from "./simulation.js";
import { MemoryStore } from "./store.js";

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);

const voteRequest = (from: string): VoteRequest => ({
  type: "vote-request",
  term: 1,
  from,
  lastLogIndex: 0,
  lastLogTerm: 0,
});

/** Elects a leader and commits three log entries. */
function committedCluster(seed: number) {
  const cluster = simulateCluster(seed);
  cluster.clock.advance(1000);
  const leader = cluster.leaders()[0]!;
  for (const command of ["one", "two", "three"]) leader.accept(command);
  cluster.clock.advance(1000);
  return { ...cluster, leader, committed: [...leader.log] };
}

describe("Raft across restarts", () => {
  it("a restarted coordinator does not vote twice in a term", () => {
    const store = new MemoryStore();
    const start = () => new Raft({ id: "a", coordinators: COORDINATORS, random: seededRandom(1), store, now: 0 });
    expect(start().receive(0, voteRequest("b"))[0]!.message).toMatchObject({ voteGranted: true });

    const restarted = start();

    expect(restarted.receive(0, voteRequest("c"))[0]!.message).toMatchObject({ voteGranted: false });
    expect({ term: restarted.currentTerm, votedFor: restarted.votedFor }).toEqual({ term: 1, votedFor: "b" });
  });

  it("restores term, vote and log, but not the commit point or role", () => {
    const { rafts, crash, restart, leader, committed } = committedCluster(1);
    const { currentTerm } = leader;

    crash(leader.id);
    restart(leader.id);

    const restarted = rafts.get(leader.id)!;
    expect(restarted).not.toBe(leader);
    expect({ term: restarted.currentTerm, votedFor: restarted.votedFor, log: restarted.log })
      .toEqual({ term: currentTerm, votedFor: leader.id, log: committed });
    expect({ role: restarted.role, commitIndex: restarted.commitIndex }).toEqual({ role: "follower", commitIndex: 0 });
  });

  it.each(SEEDS)("keeps committed log entries when the leader restarts (seed %i)", (seed) => {
    const { clock, rafts, crash, restart, leader, committed, violations } = committedCluster(seed);

    crash(leader.id);
    clock.advance(500);
    restart(leader.id);
    clock.advance(1000);

    for (const raft of rafts.values()) expect(raft.log.slice(0, 3)).toEqual(committed);
    expect(violations).toEqual([]);
  });

  it.each(SEEDS)("keeps committed log entries when a majority restarts one at a time (seed %i)", (seed) => {
    const { clock, rafts, crash, restart, leader, committed, violations } = committedCluster(seed);
    const follower = COORDINATORS.find((id) => id !== leader.id)!;

    // The leader and a follower restart before either hears from the cluster again.
    for (const id of [leader.id, follower]) {
      crash(id);
      restart(id);
    }
    clock.advance(2000);

    for (const raft of rafts.values()) expect(raft.log.slice(0, 3)).toEqual(committed);
    expect(violations).toEqual([]);
  });
});

describe("SafetyChecker", () => {
  const view = (id: string, fields: Partial<CoordinatorView>): CoordinatorView => ({
    id,
    currentTerm: 1,
    role: "follower",
    log: [],
    commitIndex: 0,
    ...fields,
  });
  const entries = (...terms: number[]) => terms.map((term, i) => ({ term, command: i }));
  const violationsOf = (...steps: CoordinatorView[][]) => {
    const checker = new SafetyChecker();
    steps.forEach((coordinators, at) => checker.check(at, coordinators));
    return checker.violations;
  };

  it("passes a safe state", () => {
    const a = view("a", { role: "leader", currentTerm: 2, log: entries(1, 2), commitIndex: 2 });
    const b = view("b", { currentTerm: 2, log: entries(1), commitIndex: 1 });
    expect(violationsOf([a, b])).toEqual([]);
  });

  it("finds two leaders in one term", () => {
    const leaders = [view("a", { role: "leader" }), view("b", { role: "leader" })];
    expect(violationsOf(leaders)).toEqual(["at 0ms: election safety: a and b both lead term 1"]);
  });

  it("finds logs that share a term at an index but differ before it", () => {
    const a = view("a", { log: [{ term: 1, command: "x" }, { term: 2, command: 1 }] });
    const b = view("b", { log: [{ term: 1, command: "y" }, { term: 2, command: 1 }] });
    expect(violationsOf([a, b])).toEqual([
      "at 0ms: log matching: a and b agree on the term at index 2 but differ at index 1",
    ]);
  });

  it("finds a committed log entry another coordinator commits differently", () => {
    const a = view("a", { log: [{ term: 1, command: "x" }], commitIndex: 1 });
    const b = view("b", { log: [{ term: 2, command: "y" }], commitIndex: 1 });
    expect(violationsOf([a], [a, b])).toContainEqual(
      'at 1ms: committed prefixes: b commits {"term":2,"command":"y"} at index 1, earlier committed {"term":1,"command":"x"}',
    );
  });

  it("finds a leader of a later term without a committed log entry", () => {
    const a = view("a", { log: entries(1), commitIndex: 1 });
    const b = view("b", { role: "leader", currentTerm: 2 });
    expect(violationsOf([a], [a, b])).toEqual([
      'at 1ms: leader completeness: b, leader of term 2, lacks {"term":1,"command":0} at index 1, committed in term 1',
    ]);
  });

  it("finds a commitIndex that moves back", () => {
    const a = view("a", { log: entries(1), commitIndex: 1 });
    const steps = [[a], [{ ...a, commitIndex: 0 }]];
    // A new object stands for a restart, which may start again from 0.
    expect(violationsOf(...steps)).toEqual([]);
    const moved = view("a", { log: entries(1), commitIndex: 1 });
    const checker = new SafetyChecker();
    checker.check(0, [moved]);
    Object.assign(moved, { commitIndex: 0 });
    checker.check(1, [moved]);
    expect(checker.violations).toEqual(["at 1ms: a commitIndex moved back from 1 to 0"]);
  });
});
