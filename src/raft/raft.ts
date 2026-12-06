// Raft leader election and log replication, after figure 2 of the Raft paper
// (Ongaro and Ousterhout). Pure: the caller passes in messages and the time,
// and sends the messages that come back.
import type {
  AppendEntriesReply,
  AppendEntriesRequest,
  LogEntry,
  Message,
  PreVoteReply,
  PreVoteRequest,
  VoteReply,
  VoteRequest,
} from "../protocol/messages.js";
import type { NodeId } from "../transport/transport.js";
import type { Random } from "../transport/random.js";
import type { PersistentState, Store } from "./store.js";

export type Role = "follower" | "candidate" | "leader";

export interface Outbound {
  to: NodeId;
  message: Message;
}

export interface Timing {
  /** A follower or candidate waits a random time in [min, max) before standing for election. */
  electionTimeoutMs: { min: number; max: number };
  heartbeatMs: number;
}

export const DEFAULT_TIMING: Timing = {
  electionTimeoutMs: { min: 150, max: 300 },
  heartbeatMs: 50,
};

/**
 * The most JSON a single append-entries request carries in log entries,
 * well under the transport's 1 MiB frame limit. Measured as the length of
 * `JSON.stringify(entries)`.
 */
export const DEFAULT_MAX_BATCH_BYTES = 256 * 1024;

export interface RaftOptions {
  id: NodeId;
  /** Every coordinator in the cluster, this one included. */
  coordinators: NodeId[];
  random: Random;
  /** Holds term, vote and log across restarts. A restarted coordinator passes the same one. */
  store: Store;
  /** The time the coordinator starts, from the caller's clock. */
  now: number;
  timing?: Timing;
  /** Caps the log entries in one append-entries request; see DEFAULT_MAX_BATCH_BYTES. */
  maxBatchBytes?: number;
}

export class Raft {
  readonly id: NodeId;
  readonly #otherCoordinators: NodeId[];
  readonly #quorum: number;
  readonly #random: Random;
  readonly #timing: Timing;
  readonly #store: Store;
  readonly #maxBatchBytes: number;

  // Figure 2 state, on all coordinators. Read it through the getters below.
  // The first three are persistent: saved to the store before any message
  // that depends on them goes out, and loaded from it on a restart.
  #currentTerm = 0;
  #votedFor: NodeId | null = null;
  readonly #log: LogEntry[] = [];
  /** Whether the persistent state changed since it was last saved. */
  #unsaved = false;
  #commitIndex = 0;

  #role: Role = "follower";
  #leaderId: NodeId | null = null;
  #deadline: number;
  #votes = new Set<NodeId>();
  /** Pre-votes granted in the open pre-vote, this coordinator's own included; null when none is open. */
  #preVotes: Set<NodeId> | null = null;
  /**
   * The round of the latest pre-vote. Not saved: it starts at the start time,
   * and pre-votes are an election timeout apart, so a restarted coordinator
   * never reuses a round (docs/PROTOCOL.md).
   */
  #round: number;
  /** When this coordinator last heard from a leader of its current term. */
  #heardFromLeader = -Infinity;

  // Figure 2 state, on the leader, per follower.
  #nextIndex = new Map<NodeId, number>();
  #matchIndex = new Map<NodeId, number>();

  constructor({
    id,
    coordinators,
    random,
    store,
    now,
    timing = DEFAULT_TIMING,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
  }: RaftOptions) {
    if (!coordinators.includes(id)) throw new Error(`${id} is not one of the coordinators`);
    this.id = id;
    this.#otherCoordinators = coordinators.filter((other) => other !== id);
    this.#quorum = Math.floor(coordinators.length / 2) + 1;
    this.#random = random;
    this.#timing = timing;
    this.#store = store;
    this.#maxBatchBytes = maxBatchBytes;
    const saved = store.load();
    if (saved) {
      this.#currentTerm = saved.currentTerm;
      this.#votedFor = saved.votedFor;
      this.#log.push(...saved.log);
    }
    this.#round = Math.floor(now);
    this.#deadline = this.#electionDeadline(now);
  }

  get currentTerm(): number {
    return this.#currentTerm;
  }

  get votedFor(): NodeId | null {
    return this.#votedFor;
  }

  /** Log entry i (from 1) is log[i - 1]. */
  get log(): readonly Readonly<LogEntry>[] {
    return this.#log;
  }

  /** Index of the last committed log entry, 0 if none. */
  get commitIndex(): number {
    return this.#commitIndex;
  }

  get role(): Role {
    return this.#role;
  }

  /** The leader of `currentTerm`, once known. */
  get leaderId(): NodeId | null {
    return this.#leaderId;
  }

  /** When `tick` next has work: an election timeout or a heartbeat. */
  get deadline(): number {
    return this.#deadline;
  }

  get lastLogIndex(): number {
    return this.#log.length;
  }

  get lastLogTerm(): number {
    return this.#log.at(-1)?.term ?? 0;
  }

  /**
   * Appends a log entry holding `command` if this coordinator is the leader.
   * Returns whether it did. The log entry goes out with the next heartbeat
   * and commits once a quorum stores it.
   */
  accept(command: unknown): boolean {
    if (this.#role !== "leader") return false;
    // Saved before the leader counts its own copy towards a quorum.
    this.#log.push({ term: this.#currentTerm, command });
    this.#save();
    this.#advanceCommit();
    return true;
  }

  /** Call when the time reaches `deadline`. */
  tick(now: number): Outbound[] {
    if (now < this.#deadline) return [];
    return this.#saved(this.#role === "leader" ? this.#heartbeats(now) : this.#startPreVote(now));
  }

  receive(now: number, message: Message): Outbound[] {
    return this.#saved(this.#receive(now, message));
  }

  /** Saves the persistent state if it changed, then lets `out` be sent. */
  #saved(out: Outbound[]): Outbound[] {
    if (this.#unsaved) this.#save();
    return out;
  }

  #save(): void {
    const state: PersistentState = { currentTerm: this.#currentTerm, votedFor: this.#votedFor, log: this.#log };
    this.#store.save(state);
    this.#unsaved = false;
  }

  #receive(now: number, message: Message): Outbound[] {
    // `from` is only checked as non-empty on the wire, so trust it no further
    // than naming one of the known coordinators.
    if (!this.#otherCoordinators.includes(message.from)) return [];
    // A pre-vote request's term is only proposed, not the sender's own.
    if (message.type === "pre-vote-request") return [this.#answerPreVote(now, message)];
    if (message.term > this.#currentTerm) this.#stepDown(now, message.term);

    switch (message.type) {
      case "vote-request":
        return [this.#answerVote(now, message)];
      case "vote-reply":
        return this.#countVote(now, message);
      case "pre-vote-reply":
        return this.#countPreVote(now, message);
      case "append-entries-request":
        return [this.#answerAppendEntries(now, message)];
      case "append-entries-reply":
        return this.#handleAppendEntriesReply(message);
    }
  }

  /**
   * Asks whether this coordinator could win an election in the next term
   * (pre-vote, Raft thesis §9.6), changing and saving nothing. A candidate
   * whose election timed out asks again first, as a follower.
   */
  #startPreVote(now: number): Outbound[] {
    this.#role = "follower";
    this.#leaderId = null;
    // `#heardFromLeader` stays: this coordinator has not heard from a leader
    // for a whole election timeout, so it already lets others' pre-votes through.
    this.#preVotes = new Set([this.id]);
    this.#round += 1;
    this.#deadline = this.#electionDeadline(now);
    if (this.#preVotes.size >= this.#quorum) return this.#standForElection(now);
    return this.#broadcast({
      type: "pre-vote-request",
      term: this.#currentTerm + 1,
      from: this.id,
      round: this.#round,
      lastLogIndex: this.lastLogIndex,
      lastLogTerm: this.lastLogTerm,
    });
  }

  /**
   * Grants a pre-vote to a coordinator whose log is up to date, unless a
   * leader is still in touch: then the requester is the one cut off.
   */
  #answerPreVote(now: number, request: PreVoteRequest): Outbound {
    const leaderInTouch =
      this.#role === "leader" || now - this.#heardFromLeader < this.#timing.electionTimeoutMs.min;
    const voteGranted = request.term > this.#currentTerm && !leaderInTouch && this.#isUpToDate(request);
    const reply: PreVoteReply = {
      type: "pre-vote-reply",
      term: this.#currentTerm,
      from: this.id,
      proposedTerm: request.term,
      round: request.round,
      voteGranted,
    };
    return { to: request.from, message: reply };
  }

  #countPreVote(now: number, reply: PreVoteReply): Outbound[] {
    // A reply from a higher term has already ended the pre-vote by stepping
    // down. A grant for another term or round answers an earlier pre-vote.
    const answersThis = reply.proposedTerm === this.#currentTerm + 1 && reply.round === this.#round;
    if (!this.#preVotes || !reply.voteGranted || !answersThis) return [];
    this.#preVotes.add(reply.from);
    return this.#preVotes.size >= this.#quorum ? this.#standForElection(now) : [];
  }

  #standForElection(now: number): Outbound[] {
    this.#preVotes = null;
    this.#currentTerm += 1;
    this.#role = "candidate";
    this.#votedFor = this.id;
    this.#unsaved = true;
    this.#leaderId = null;
    this.#votes = new Set([this.id]);
    this.#deadline = this.#electionDeadline(now);
    if (this.#votes.size >= this.#quorum) return this.#becomeLeader(now);
    return this.#broadcast({
      type: "vote-request",
      term: this.#currentTerm,
      from: this.id,
      lastLogIndex: this.lastLogIndex,
      lastLogTerm: this.lastLogTerm,
    });
  }

  /** Whether a log ending at the request's position is at least as up to date as this one (§5.4.1). */
  #isUpToDate(request: VoteRequest | PreVoteRequest): boolean {
    return (
      request.lastLogTerm > this.lastLogTerm ||
      (request.lastLogTerm === this.lastLogTerm && request.lastLogIndex >= this.lastLogIndex)
    );
  }

  #answerVote(now: number, request: VoteRequest): Outbound {
    const voteGranted =
      request.term === this.#currentTerm &&
      (this.#votedFor === null || this.#votedFor === request.from) &&
      this.#isUpToDate(request);
    if (voteGranted) {
      this.#votedFor = request.from;
      this.#unsaved = true;
      this.#deadline = this.#electionDeadline(now);
    }
    const reply: VoteReply = { type: "vote-reply", term: this.#currentTerm, from: this.id, voteGranted };
    return { to: request.from, message: reply };
  }

  #countVote(now: number, reply: VoteReply): Outbound[] {
    if (this.#role !== "candidate" || reply.term !== this.#currentTerm || !reply.voteGranted) return [];
    this.#votes.add(reply.from);
    return this.#votes.size >= this.#quorum ? this.#becomeLeader(now) : [];
  }

  #becomeLeader(now: number): Outbound[] {
    this.#role = "leader";
    this.#leaderId = this.id;
    for (const follower of this.#otherCoordinators) {
      this.#nextIndex.set(follower, this.lastLogIndex + 1);
      this.#matchIndex.set(follower, 0);
    }
    return this.#heartbeats(now);
  }

  /**
   * Sends each follower the log entries from its `nextIndex` on. A heartbeat
   * is the same request with no log entries.
   */
  #heartbeats(now: number): Outbound[] {
    this.#deadline = now + this.#timing.heartbeatMs;
    return this.#otherCoordinators.map((follower) => this.#appendEntriesTo(follower));
  }

  #appendEntriesTo(follower: NodeId): Outbound {
    const prevLogIndex = this.#nextIndex.get(follower)! - 1;
    const request: AppendEntriesRequest = {
      type: "append-entries-request",
      term: this.#currentTerm,
      from: this.id,
      prevLogIndex,
      prevLogTerm: this.#termAt(prevLogIndex),
      entries: this.#batchFrom(prevLogIndex),
      leaderCommit: this.#commitIndex,
    };
    return { to: follower, message: request };
  }

  /**
   * The log entries after `prevLogIndex` that fit in `maxBatchBytes`, and at
   * least one, so a log entry larger than the cap still goes. A follower
   * further behind gets the rest in later requests as its match point moves.
   */
  #batchFrom(prevLogIndex: number): LogEntry[] {
    const entries: LogEntry[] = [];
    let bytes = 2; // the list's brackets
    for (const entry of this.#log.slice(prevLogIndex)) {
      bytes += JSON.stringify(entry).length + (entries.length > 0 ? 1 : 0);
      if (bytes > this.#maxBatchBytes && entries.length > 0) break;
      entries.push(entry);
    }
    return entries;
  }

  #handleAppendEntriesReply(reply: AppendEntriesReply): Outbound[] {
    if (this.#role !== "leader" || reply.term !== this.#currentTerm) return [];
    const follower = reply.from;
    const matchIndex = this.#matchIndex.get(follower)!;
    if (reply.success) {
      // A reply can be late or duplicated: never move the match point back.
      if (reply.matchIndex > this.lastLogIndex) return [];
      const matched = Math.max(matchIndex, reply.matchIndex);
      this.#matchIndex.set(follower, matched);
      this.#nextIndex.set(follower, Math.max(this.#nextIndex.get(follower)!, matched + 1));
      this.#advanceCommit();
      return [];
    }
    // A failure does not say which request failed, so a late one must not
    // step back past what the follower already matched.
    this.#nextIndex.set(follower, Math.max(matchIndex + 1, this.#nextIndex.get(follower)! - 1));
    return [this.#appendEntriesTo(follower)];
  }

  /**
   * Commits the highest index stored on a quorum, but only through a log
   * entry of the current term (figure 8): an older one could still be lost.
   */
  #advanceCommit(): void {
    for (let index = this.lastLogIndex; index > this.#commitIndex; index--) {
      if (this.#termAt(index) !== this.#currentTerm) return;
      const stored = 1 + [...this.#matchIndex.values()].filter((match) => match >= index).length;
      if (stored >= this.#quorum) {
        this.#commitIndex = index;
        return;
      }
    }
  }

  #answerAppendEntries(now: number, request: AppendEntriesRequest): Outbound {
    const current = request.term === this.#currentTerm;
    if (current) {
      // Only one leader per term, so a candidate that hears from it gives up.
      this.#role = "follower";
      this.#leaderId = request.from;
      this.#preVotes = null;
      this.#heardFromLeader = now;
      this.#deadline = this.#electionDeadline(now);
    }
    const matches =
      request.prevLogIndex <= this.lastLogIndex && this.#termAt(request.prevLogIndex) === request.prevLogTerm;
    const envelope = { type: "append-entries-reply", term: this.#currentTerm, from: this.id } as const;
    if (!current || !matches) return { to: request.from, message: { ...envelope, success: false } };

    request.entries.forEach((entry, i) => {
      const index = request.prevLogIndex + 1 + i;
      if (index <= this.lastLogIndex && this.#termAt(index) === entry.term) return;
      // Only a conflict truncates: a stale or duplicate request that matches
      // must not drop log entries a later request appended.
      if (index <= this.lastLogIndex) this.#log.length = index - 1;
      this.#log.push(entry);
      this.#unsaved = true;
    });
    const lastNewIndex = request.prevLogIndex + request.entries.length;
    if (request.leaderCommit > this.#commitIndex) {
      this.#commitIndex = Math.max(this.#commitIndex, Math.min(request.leaderCommit, lastNewIndex));
    }
    return { to: request.from, message: { ...envelope, success: true, matchIndex: lastNewIndex } };
  }

  /** Term of the log entry at `index`, 0 for index 0. */
  #termAt(index: number): number {
    return index === 0 ? 0 : this.#log[index - 1]!.term;
  }

  #stepDown(now: number, term: number): void {
    if (this.#role === "leader") this.#deadline = this.#electionDeadline(now);
    this.#currentTerm = term;
    this.#votedFor = null;
    this.#unsaved = true;
    this.#role = "follower";
    this.#leaderId = null;
    this.#preVotes = null;
    this.#heardFromLeader = -Infinity;
  }

  #electionDeadline(now: number): number {
    const { min, max } = this.#timing.electionTimeoutMs;
    return now + min + Math.floor(this.#random() * (max - min));
  }

  #broadcast(message: Message): Outbound[] {
    return this.#otherCoordinators.map((to) => ({ to, message }));
  }
}
