// Pre-vote (Raft thesis §9.6): a coordinator cut off from the others must not
// raise its term, so rejoining does not force the majority into an election.
import { describe, expect, it } from "vitest";
import type { AppendEntriesRequest, PreVoteRequest } from "../protocol/messages.js";
import { seededRandom } from "../transport/random.js";
import { DEFAULT_TIMING, Raft } from "./raft.js";
import { COORDINATORS, simulateCluster } from "./simulation.js";
import { MemoryStore, type PersistentState } from "./store.js";

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const MIN_TIMEOUT = DEFAULT_TIMING.electionTimeoutMs.min;

describe("Raft pre-vote in a cluster", () => {
  it.each(SEEDS)("an isolated follower rejoins without changing the leader or term (seed %i)", (seed) => {
    const { clock, transport, rafts, leaders } = simulateCluster(seed);
    clock.advance(1000);
    const [leader] = leaders();
    const term = leader!.currentTerm;
    const isolated = COORDINATORS.find((id) => id !== leader!.id)!;

    // About 30 election timeouts on its own.
    transport.partition([isolated], COORDINATORS.filter((id) => id !== isolated));
    clock.advance(7000);
    transport.heal();
    clock.advance(1000);

    expect(leaders().map((raft) => [raft.id, raft.currentTerm])).toEqual([[leader!.id, term]]);
    for (const raft of rafts.values()) {
      expect([raft.id, raft.currentTerm, raft.leaderId]).toEqual([raft.id, term, leader!.id]);
    }
  });

  it.each(SEEDS)("5 coordinators: a cut-off minority of followers, with lost messages, rejoins without an election (seed %i)", (seed) => {
    const ids = ["a", "b", "c", "d", "e"];
    const { clock, transport, rafts, leaders, violations } = simulateCluster(seed, ids);
    clock.advance(1000);
    const [leader] = leaders();
    const term = leader!.currentTerm;
    const random = seededRandom(seed + 77);
    const followers = ids.filter((id) => id !== leader!.id).sort(() => random() - 0.5);
    const minority = followers.slice(0, 1 + Math.floor(random() * 2));

    transport.partition(minority, ids.filter((id) => !minority.includes(id)));
    transport.setFaults({ dropRate: 0.05, reorderMs: 20 });
    clock.advance(5000);
    transport.heal();
    clock.advance(2000);

    expect(violations).toEqual([]);
    for (const id of minority) expect(rafts.get(id)!.currentTerm).toBeLessThanOrEqual(term);
    expect(leaders().map((raft) => [raft.id, raft.currentTerm])).toEqual([[leader!.id, term]]);
  });

  it.each(SEEDS)("a lone coordinator keeps its term however long it waits (seed %i)", (seed) => {
    const { clock, transport, rafts } = simulateCluster(seed);
    transport.partition(["a"], ["b"], ["c"]);

    clock.advance(10_000);

    for (const raft of rafts.values()) expect([raft.currentTerm, raft.role]).toEqual([0, "follower"]);
  });
});

describe("Raft pre-vote messages", () => {
  /** Counts saves, to show a pre-vote changes nothing persistent. */
  class CountingStore extends MemoryStore {
    saves = 0;
    override save(state: PersistentState): void {
      this.saves++;
      super.save(state);
    }
  }
  const raft = (store = new CountingStore()) =>
    new Raft({ id: "a", coordinators: COORDINATORS, random: seededRandom(1), store, now: 0 });
  const preVoteRequest = (fields: Partial<PreVoteRequest> = {}): PreVoteRequest => ({
    type: "pre-vote-request",
    term: 1,
    from: "c",
    round: 1,
    lastLogIndex: 0,
    lastLogTerm: 0,
    ...fields,
  });
  const heartbeat = (term: number, from = "b"): AppendEntriesRequest => ({
    type: "append-entries-request",
    term,
    from,
    prevLogIndex: 0,
    prevLogTerm: 0,
    entries: [],
    leaderCommit: 0,
  });

  it("on election timeout asks for pre-votes for the next term, changing and saving nothing", () => {
    const store = new CountingStore();
    const node = raft(store);

    const out = node.tick(node.deadline);

    const request = { type: "pre-vote-request", term: 1, from: "a", round: 1, lastLogIndex: 0, lastLogTerm: 0 };
    expect(out).toEqual([{ to: "b", message: request }, { to: "c", message: request }]);
    expect([node.currentTerm, node.votedFor, node.role, store.saves]).toEqual([0, null, "follower", 0]);
  });

  it("stands for election only with pre-votes from a quorum", () => {
    const node = raft();
    node.tick(node.deadline);

    expect(node.receive(0, { type: "pre-vote-reply", term: 0, from: "b", proposedTerm: 1, round: 1, voteGranted: false })).toEqual([]);
    expect(node.currentTerm).toBe(0);
    const out = node.receive(0, { type: "pre-vote-reply", term: 0, from: "c", proposedTerm: 1, round: 1, voteGranted: true });

    expect([node.currentTerm, node.role, node.votedFor]).toEqual([1, "candidate", "a"]);
    expect(out.map(({ message }) => message.type)).toEqual(["vote-request", "vote-request"]);
  });

  it("counts a grant from a coordinator whose term is behind", () => {
    const store = new CountingStore();
    store.save({ currentTerm: 3, votedFor: null, log: [] });
    const node = raft(store);
    node.tick(node.deadline);

    node.receive(0, { type: "pre-vote-reply", term: 1, from: "c", proposedTerm: 4, round: 1, voteGranted: true });

    expect([node.currentTerm, node.role]).toEqual([4, "candidate"]);
  });

  it("ignores a pre-vote that arrives after it heard from a leader", () => {
    const node = raft();
    node.tick(node.deadline);
    node.receive(0, heartbeat(1));

    const out = node.receive(0, { type: "pre-vote-reply", term: 0, from: "c", proposedTerm: 1, round: 1, voteGranted: true });

    expect(out).toEqual([]);
    expect([node.currentTerm, node.role, node.leaderId]).toEqual([1, "follower", "b"]);
  });

  it("ignores a late grant from a pre-vote for an earlier term, so a live leader keeps leading", () => {
    const a = raft();
    const c = new Raft({ id: "c", coordinators: COORDINATORS, random: seededRandom(2), store: new MemoryStore(), now: 0 });
    // a asks for a pre-vote for term 1; c grants it, but the reply is held back.
    const [request] = a.tick(a.deadline);
    const [lateGrant] = c.receive(a.deadline, request!.message);
    expect(lateGrant!.message).toMatchObject({ type: "pre-vote-reply", voteGranted: true });
    // b leads term 1, and a and c hear it.
    a.receive(1000, heartbeat(1));
    c.receive(1000, heartbeat(1));
    // a loses b (c still hears it), times out and asks for a pre-vote for term 2.
    const timeout = a.deadline;
    a.tick(timeout);
    c.receive(timeout, heartbeat(1));

    const out = a.receive(timeout + 1, lateGrant!.message);

    expect(out).toEqual([]);
    expect([a.currentTerm, a.role]).toEqual([1, "follower"]);
    expect([c.currentTerm, c.leaderId]).toEqual([1, "b"]);
  });

  it("ignores a late grant from an earlier pre-vote in the same term, so a live leader keeps leading", () => {
    const a = raft();
    const c = new Raft({ id: "c", coordinators: COORDINATORS, random: seededRandom(2), store: new MemoryStore(), now: 0 });
    const voteRequest = { type: "vote-request", term: 1, from: "b", lastLogIndex: 0, lastLogTerm: 0 } as const;
    // b stands in term 1; a and c see its vote request but no leader yet.
    a.receive(10, voteRequest);
    c.receive(10, voteRequest);
    // a times out before b's first heartbeat and asks for a pre-vote for term 2;
    // c, which has heard from no leader, grants it, but the reply is held back.
    const first = a.deadline;
    const [request] = a.tick(first);
    const [lateGrant] = c.receive(first, request!.message);
    expect(lateGrant!.message).toMatchObject({ type: "pre-vote-reply", proposedTerm: 2, voteGranted: true });
    // b leads term 1, and a and c hear it.
    a.receive(first + 1, heartbeat(1));
    c.receive(first + 1, heartbeat(1));
    // a loses b (c still hears it), times out and asks again for term 2, still in term 1.
    const second = a.deadline;
    a.tick(second);
    c.receive(second, heartbeat(1));

    const out = a.receive(second + 1, lateGrant!.message);

    expect(out).toEqual([]);
    expect([a.currentTerm, a.role]).toEqual([1, "follower"]);
  });

  it("after a restart, ignores a grant for a pre-vote of the process before", () => {
    const store = new CountingStore();
    const before = raft(store);
    const oldRequest = before.tick(before.deadline)[0]!.message;
    const oldGrant = { type: "pre-vote-reply", term: 0, from: "c", proposedTerm: 1, round: (oldRequest as PreVoteRequest).round, voteGranted: true } as const;
    const after = new Raft({ id: "a", coordinators: COORDINATORS, random: seededRandom(3), store, now: 1000 });
    const newRequest = after.tick(after.deadline)[0]!.message;

    expect((newRequest as PreVoteRequest).round).toBeGreaterThan(oldGrant.round);
    expect(after.receive(after.deadline, oldGrant)).toEqual([]);
    expect([after.currentTerm, after.role]).toEqual([0, "follower"]);
  });

  it("steps down to a higher term in a pre-vote reply and ends its pre-vote", () => {
    const node = raft();
    node.tick(node.deadline);

    node.receive(0, { type: "pre-vote-reply", term: 4, from: "b", proposedTerm: 1, round: 1, voteGranted: false });
    const late = node.receive(0, { type: "pre-vote-reply", term: 0, from: "c", proposedTerm: 1, round: 1, voteGranted: true });

    expect(late).toEqual([]);
    expect([node.currentTerm, node.role]).toEqual([4, "follower"]);
  });

  it("grants a pre-vote without changing its term, vote, timer or store", () => {
    const store = new CountingStore();
    const node = raft(store);
    const deadline = node.deadline;

    const out = node.receive(0, preVoteRequest({ term: 5 }));

    expect(out).toEqual([{ to: "c", message: { type: "pre-vote-reply", term: 0, from: "a", proposedTerm: 5, round: 1, voteGranted: true } }]);
    expect([node.currentTerm, node.votedFor, node.deadline, store.saves]).toEqual([0, null, deadline, 0]);
  });

  it("refuses a pre-vote to a log that is behind", () => {
    const node = raft();
    node.receive(0, { ...heartbeat(1), entries: [{ term: 1, command: null }] });
    const later = MIN_TIMEOUT;

    const out = node.receive(later, preVoteRequest({ term: 2 }));

    expect(out[0]!.message).toMatchObject({ type: "pre-vote-reply", term: 1, voteGranted: false });
  });

  it("refuses a pre-vote while it hears from a leader, and grants once the leader is quiet", () => {
    const node = raft();
    node.receive(100, heartbeat(1));

    const during = node.receive(100 + MIN_TIMEOUT - 1, preVoteRequest({ term: 2 }));
    const after = node.receive(100 + MIN_TIMEOUT, preVoteRequest({ term: 2 }));

    expect(during[0]!.message).toMatchObject({ voteGranted: false });
    expect(after[0]!.message).toMatchObject({ voteGranted: true });
    expect([node.currentTerm, node.leaderId]).toEqual([1, "b"]);
  });

  it("refuses a pre-vote for a term not above its own", () => {
    const node = raft();
    node.receive(0, heartbeat(3));

    const out = node.receive(MIN_TIMEOUT, preVoteRequest({ term: 3 }));

    expect(out[0]!.message).toMatchObject({ term: 3, voteGranted: false });
  });

  it("a leader refuses every pre-vote and stays leader", () => {
    const { clock, leaders } = simulateCluster(1);
    clock.advance(1000);
    const [leader] = leaders();
    const term = leader!.currentTerm;
    const from = COORDINATORS.find((id) => id !== leader!.id)!;

    const out = leader!.receive(clock.now() + 10_000, preVoteRequest({ from, term: term + 5 }));

    expect(out[0]!.message).toMatchObject({ type: "pre-vote-reply", term, voteGranted: false });
    expect([leader!.role, leader!.currentTerm]).toEqual(["leader", term]);
  });

  it("a coordinator restarted from its store pre-votes from its saved term", () => {
    const store = new CountingStore();
    store.save({ currentTerm: 6, votedFor: "b", log: [{ term: 6, command: null }] });
    const node = raft(store);

    const out = node.tick(node.deadline);

    expect(out[0]!.message).toEqual({ type: "pre-vote-request", term: 7, from: "a", round: 1, lastLogIndex: 1, lastLogTerm: 6 });
    expect([node.currentTerm, node.votedFor]).toEqual([6, "b"]);
  });
});
