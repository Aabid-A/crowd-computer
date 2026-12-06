import { describe, expect, it } from "vitest";
import type { AppendEntriesRequest, AppendEntriesReply, LogEntry, PreVoteRequest } from "../protocol/messages.js";
import { seededRandom } from "../transport/random.js";
import { Raft } from "./raft.js";
import { MemoryStore } from "./store.js";
import { COORDINATORS, simulateCluster } from "./simulation.js";

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);

function electedCluster(seed: number) {
  const cluster = simulateCluster(seed);
  cluster.clock.advance(1000);
  const [leader] = cluster.leaders();
  return { ...cluster, leader: leader! };
}

/** Every coordinator holds the same log and the same commit point. */
function expectConverged(rafts: Map<string, Raft>, log: LogEntry[], commitIndex: number) {
  for (const raft of rafts.values()) {
    expect({ id: raft.id, log: raft.log, commitIndex: raft.commitIndex }).toEqual({ id: raft.id, log, commitIndex });
  }
}

/** Elects a leader, commits one log entry, then cuts the leader off alone and has both sides accept one. */
function splitCluster(seed: number) {
  const cluster = electedCluster(seed);
  const { clock, transport, leader } = cluster;
  leader.accept("before");
  clock.advance(1000);

  const others = COORDINATORS.filter((id) => id !== leader.id);
  transport.partition([leader.id], others);
  const acceptedInMinority = leader.accept("minority");
  clock.advance(1000);
  const majorityLeader = cluster.leaders().find((raft) => raft.id !== leader.id)!;
  majorityLeader.accept("majority");
  clock.advance(1000);
  return { ...cluster, oldLeader: leader, majorityLeader, acceptedInMinority };
}

describe("Raft log replication", () => {
  it.each(SEEDS)("commits accepted log entries and followers converge (seed %i)", (seed) => {
    const { clock, rafts, leader, violations } = electedCluster(seed);

    for (const command of ["one", "two", "three"]) expect(leader.accept(command)).toBe(true);
    clock.advance(1000);

    const term = leader.currentTerm;
    const log = ["one", "two", "three"].map((command) => ({ term, command }));
    expectConverged(rafts, log, 3);
    expect(violations).toEqual([]);
  });

  it.each(SEEDS)("commits on a quorum while one follower is crashed (seed %i)", (seed) => {
    const { clock, crash, leader } = electedCluster(seed);
    const follower = COORDINATORS.find((id) => id !== leader.id)!;

    crash(follower);
    leader.accept("one");
    clock.advance(1000);

    expect(leader.commitIndex).toBe(1);
  });

  it.each(SEEDS)("a leader in a minority partition commits nothing (seed %i)", (seed) => {
    const { oldLeader, majorityLeader, acceptedInMinority } = splitCluster(seed);

    expect(acceptedInMinority).toBe(true);
    expect(oldLeader.log.map((entry) => entry.command)).toEqual(["before", "minority"]);
    expect(oldLeader.commitIndex).toBe(1);
    expect(majorityLeader.log.map((entry) => entry.command)).toEqual(["before", "majority"]);
    expect(majorityLeader.commitIndex).toBe(2);
  });

  it.each(SEEDS)("repairs a divergent follower log after the partition heals (seed %i)", (seed) => {
    const { clock, transport, rafts, oldLeader, majorityLeader, violations } = splitCluster(seed);

    transport.heal();
    clock.advance(1000);

    expect(oldLeader.role).toBe("follower");
    expect(majorityLeader.log.map((entry) => entry.command)).toEqual(["before", "majority"]);
    expectConverged(rafts, [...majorityLeader.log], 2);
    expect(violations).toEqual([]);
  });

  it.each(SEEDS)("never loses a committed log entry with lost and reordered messages (seed %i)", (seed) => {
    const { clock, transport, rafts, leaders, violations } = simulateCluster(seed);
    transport.setFaults({ dropRate: 0.3, reorderMs: 40 });
    for (let i = 0; i < 30; i++) {
      clock.advance(200);
      leaders()[0]?.accept(`c${i}`);
    }

    transport.setFaults({});
    clock.advance(2000);
    const [leader] = leaders();
    leader!.accept("last");
    clock.advance(1000);

    expect(leader!.commitIndex).toBe(leader!.log.length);
    expectConverged(rafts, [...leader!.log], leader!.log.length);
    expect(violations).toEqual([]);
  });

  it("replays identically from the same seed", () => {
    const run = () => {
      const { clock, transport, leaders } = simulateCluster(7);
      transport.setFaults({ dropRate: 0.2, reorderMs: 20 });
      for (let i = 0; i < 10; i++) {
        clock.advance(300);
        leaders()[0]?.accept(i);
      }
      return transport.trace;
    };

    expect(run()).toEqual(run());
  });
});

describe("Raft log replication messages", () => {
  const raft = () => new Raft({ id: "a", coordinators: COORDINATORS, random: seededRandom(1), store: new MemoryStore(), now: 0 });

  const appendEntries = (fields: Partial<AppendEntriesRequest>): AppendEntriesRequest => ({
    type: "append-entries-request",
    term: 1,
    from: "b",
    prevLogIndex: 0,
    prevLogTerm: 0,
    entries: [],
    leaderCommit: 0,
    ...fields,
  });
  const reply = (term: number, matchIndex?: number): AppendEntriesReply =>
    matchIndex === undefined
      ? { type: "append-entries-reply", term, from: "b", success: false }
      : { type: "append-entries-reply", term, from: "b", success: true, matchIndex };

  /** Stands for election at the deadline, with the pre-vote and then the vote of "c". */
  const electA = (node: Raft) => {
    const request = node.tick(node.deadline)[0]!.message as PreVoteRequest;
    node.receive(0, { type: "pre-vote-reply", term: node.currentTerm, from: "c", proposedTerm: request.term, round: request.round, voteGranted: true });
    node.receive(0, { type: "vote-reply", term: node.currentTerm, from: "c", voteGranted: true });
    expect(node.role).toBe("leader");
  };

  it("accepts a log entry only as leader", () => {
    const node = raft();
    expect(node.accept("x")).toBe(false);
    expect(node.log).toEqual([]);

    electA(node);
    expect(node.accept("x")).toBe(true);
    expect(node.log).toEqual([{ term: 1, command: "x" }]);
  });

  it("keeps a matching prefix when a stale request arrives, and replaces conflicting log entries", () => {
    const node = raft();
    const one = { term: 1, command: "one" };
    const two = { term: 1, command: "two" };
    node.receive(0, appendEntries({ entries: [one, two] }));

    const stale = node.receive(0, appendEntries({ entries: [one] }));
    expect(node.log).toEqual([one, two]);
    expect(stale[0]!.message).toMatchObject({ success: true, matchIndex: 1 });

    const other = { term: 2, command: "other" };
    node.receive(0, appendEntries({ term: 2, prevLogIndex: 1, prevLogTerm: 1, entries: [other] }));
    expect(node.log).toEqual([one, other]);
  });

  it("refuses a request whose previous log entry does not match", () => {
    const node = raft();

    const out = node.receive(0, appendEntries({ prevLogIndex: 1, prevLogTerm: 1 }));

    expect(out[0]!.message).toMatchObject({ success: false });
  });

  it("a follower commits up to the last new log entry, at most", () => {
    const node = raft();

    node.receive(0, appendEntries({ entries: [{ term: 1, command: "one" }], leaderCommit: 5 }));

    expect(node.commitIndex).toBe(1);
  });

  it("commits a log entry from an earlier term only through one of the current term (figure 8)", () => {
    const node = raft();
    node.receive(0, appendEntries({ entries: [{ term: 1, command: "old" }] }));
    electA(node);
    expect(node.currentTerm).toBe(2);

    node.receive(0, reply(2, 1));
    expect(node.commitIndex).toBe(0);

    node.accept("new");
    node.receive(0, reply(2, 2));
    expect(node.commitIndex).toBe(2);
  });

  it("late failures never move the next request below what the follower already matched", () => {
    const node = raft();
    electA(node);
    for (const command of ["x", "y", "z"]) node.accept(command);
    node.receive(0, reply(1, 3));

    for (let i = 0; i < 3; i++) {
      const out = node.receive(0, reply(1));
      expect(out).toHaveLength(1);
      expect(out[0]!.message).toMatchObject({ prevLogIndex: 3, entries: [] });
    }
  });

  it("a late success never moves the match point back", () => {
    const node = raft();
    electA(node);
    for (const command of ["x", "y"]) node.accept(command);
    node.receive(0, reply(1, 2));
    node.receive(0, reply(1, 1));

    const [retry] = node.receive(0, reply(1));
    expect(retry!.message).toMatchObject({ prevLogIndex: 2 });
  });
});
