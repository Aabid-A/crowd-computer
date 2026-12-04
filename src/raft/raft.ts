// Raft leader election, after figure 2 of the Raft paper (Ongaro and
// Ousterhout). Pure: the caller passes in messages and the time, and sends the
// messages that come back. Log replication and commit come later.
import type {
  AppendEntriesRequest,
  LogEntry,
  Message,
  VoteReply,
  VoteRequest,
} from "../protocol/messages.js";
import type { NodeId } from "../transport/transport.js";
import type { Random } from "../transport/random.js";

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

export interface RaftOptions {
  id: NodeId;
  /** Every coordinator in the cluster, this one included. */
  coordinators: NodeId[];
  random: Random;
  /** The time the coordinator starts, from the caller's clock. */
  now: number;
  timing?: Timing;
}

export class Raft {
  readonly id: NodeId;
  readonly #otherCoordinators: NodeId[];
  readonly #quorum: number;
  readonly #random: Random;
  readonly #timing: Timing;

  // Figure 2 state, on all coordinators.
  currentTerm = 0;
  votedFor: NodeId | null = null;
  /** Log entry i (from 1) is log[i - 1]. */
  readonly log: LogEntry[] = [];
  commitIndex = 0;

  role: Role = "follower";
  /** The leader of `currentTerm`, once known. */
  leaderId: NodeId | null = null;
  /** When `tick` next has work: an election timeout or a heartbeat. */
  deadline: number;
  #votes = new Set<NodeId>();

  constructor({ id, coordinators, random, now, timing = DEFAULT_TIMING }: RaftOptions) {
    if (!coordinators.includes(id)) throw new Error(`${id} is not one of the coordinators`);
    this.id = id;
    this.#otherCoordinators = coordinators.filter((other) => other !== id);
    this.#quorum = Math.floor(coordinators.length / 2) + 1;
    this.#random = random;
    this.#timing = timing;
    this.deadline = this.#electionDeadline(now);
  }

  get lastLogIndex(): number {
    return this.log.length;
  }

  get lastLogTerm(): number {
    return this.log.at(-1)?.term ?? 0;
  }

  /** Call when the time reaches `deadline`. */
  tick(now: number): Outbound[] {
    if (now < this.deadline) return [];
    return this.role === "leader" ? this.#heartbeats(now) : this.#standForElection(now);
  }

  receive(now: number, message: Message): Outbound[] {
    // `from` is only checked as non-empty on the wire, so trust it no further
    // than naming one of the known coordinators.
    if (!this.#otherCoordinators.includes(message.from)) return [];
    if (message.term > this.currentTerm) this.#stepDown(now, message.term);

    switch (message.type) {
      case "vote-request":
        return [this.#answerVote(now, message)];
      case "vote-reply":
        return this.#countVote(now, message);
      case "append-entries-request":
        return [this.#answerAppendEntries(now, message)];
      case "append-entries-reply":
        // Stepping down on a higher term is all election needs from a reply.
        return [];
    }
  }

  #standForElection(now: number): Outbound[] {
    this.currentTerm += 1;
    this.role = "candidate";
    this.votedFor = this.id;
    this.leaderId = null;
    this.#votes = new Set([this.id]);
    this.deadline = this.#electionDeadline(now);
    if (this.#votes.size >= this.#quorum) return this.#becomeLeader(now);
    return this.#broadcast({
      type: "vote-request",
      term: this.currentTerm,
      from: this.id,
      lastLogIndex: this.lastLogIndex,
      lastLogTerm: this.lastLogTerm,
    });
  }

  #answerVote(now: number, request: VoteRequest): Outbound {
    const upToDate =
      request.lastLogTerm > this.lastLogTerm ||
      (request.lastLogTerm === this.lastLogTerm && request.lastLogIndex >= this.lastLogIndex);
    const voteGranted =
      request.term === this.currentTerm &&
      (this.votedFor === null || this.votedFor === request.from) &&
      upToDate;
    if (voteGranted) {
      this.votedFor = request.from;
      this.deadline = this.#electionDeadline(now);
    }
    const reply: VoteReply = { type: "vote-reply", term: this.currentTerm, from: this.id, voteGranted };
    return { to: request.from, message: reply };
  }

  #countVote(now: number, reply: VoteReply): Outbound[] {
    if (this.role !== "candidate" || reply.term !== this.currentTerm || !reply.voteGranted) return [];
    this.#votes.add(reply.from);
    return this.#votes.size >= this.#quorum ? this.#becomeLeader(now) : [];
  }

  #becomeLeader(now: number): Outbound[] {
    this.role = "leader";
    this.leaderId = this.id;
    return this.#heartbeats(now);
  }

  /** A heartbeat is an append-entries request with no log entries. */
  #heartbeats(now: number): Outbound[] {
    this.deadline = now + this.#timing.heartbeatMs;
    return this.#broadcast({
      type: "append-entries-request",
      term: this.currentTerm,
      from: this.id,
      prevLogIndex: this.lastLogIndex,
      prevLogTerm: this.lastLogTerm,
      entries: [],
      leaderCommit: this.commitIndex,
    });
  }

  #answerAppendEntries(now: number, request: AppendEntriesRequest): Outbound {
    const current = request.term === this.currentTerm;
    if (current) {
      // Only one leader per term, so a candidate that hears from it gives up.
      this.role = "follower";
      this.leaderId = request.from;
      this.deadline = this.#electionDeadline(now);
    }
    // Appending log entries is log replication, not built yet: refuse them.
    const matches =
      request.prevLogIndex <= this.lastLogIndex &&
      (request.prevLogIndex === 0 || this.log[request.prevLogIndex - 1]!.term === request.prevLogTerm);
    const success = current && matches && request.entries.length === 0;
    const envelope = { type: "append-entries-reply", term: this.currentTerm, from: this.id } as const;
    return {
      to: request.from,
      message: success
        ? { ...envelope, success, matchIndex: request.prevLogIndex }
        : { ...envelope, success },
    };
  }

  #stepDown(now: number, term: number): void {
    if (this.role === "leader") this.deadline = this.#electionDeadline(now);
    this.currentTerm = term;
    this.votedFor = null;
    this.role = "follower";
    this.leaderId = null;
  }

  #electionDeadline(now: number): number {
    const { min, max } = this.#timing.electionTimeoutMs;
    return now + min + Math.floor(this.#random() * (max - min));
  }

  #broadcast(message: Message): Outbound[] {
    return this.#otherCoordinators.map((to) => ({ to, message }));
  }
}
