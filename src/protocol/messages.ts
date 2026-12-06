// The messages described in docs/PROTOCOL.md. Change that file first.

export interface LogEntry {
  term: number;
  /** Any JSON value. Its contents are not defined yet. */
  command: unknown;
}

interface Envelope {
  term: number;
  from: string;
}

export interface VoteRequest extends Envelope {
  type: "vote-request";
  lastLogIndex: number;
  lastLogTerm: number;
}

export interface VoteReply extends Envelope {
  type: "vote-reply";
  voteGranted: boolean;
}

/** `term` is the term the sender would stand in: its own term plus one. */
export interface PreVoteRequest extends Envelope {
  type: "pre-vote-request";
  /** Which of the sender's pre-votes this is; never reused. */
  round: number;
  lastLogIndex: number;
  lastLogTerm: number;
}

/** `term` is the replier's own term, 0 if it has never seen one. */
export interface PreVoteReply extends Envelope {
  type: "pre-vote-reply";
  /** The term of the pre-vote request this answers. */
  proposedTerm: number;
  /** The round of the pre-vote request this answers. */
  round: number;
  voteGranted: boolean;
}

export interface AppendEntriesRequest extends Envelope {
  type: "append-entries-request";
  prevLogIndex: number;
  prevLogTerm: number;
  entries: LogEntry[];
  leaderCommit: number;
}

export type AppendEntriesReply = Envelope & { type: "append-entries-reply" } & (
    | { success: true; matchIndex: number }
    | { success: false }
  );

export type Message =
  | VoteRequest
  | VoteReply
  | PreVoteRequest
  | PreVoteReply
  | AppendEntriesRequest
  | AppendEntriesReply;

// Log entry commands.

/** A job: one Mandelbrot frame and how it splits into tiles. */
export interface JobSpec {
  id: string;
  width: number;
  height: number;
  tileSize: number;
  centerX: number;
  centerY: number;
  pixelSize: number;
  maxIterations: number;
  /** Results carry smooth iteration counts, in 64ths; see docs/PROTOCOL.md. */
  smooth?: true;
}

export interface JobCommand {
  type: "job";
  job: JobSpec;
}

export interface TileResultCommand {
  type: "tile-result";
  job: string;
  tile: number;
  /** The workers whose results agreed, at least two. */
  workers: string[];
  /** Workers whose results disagreed with `iterations`. */
  rejected: string[];
  /** Values text: the tile's values as base64 of little-endian Uint16s. */
  iterations: string;
}

export type Command = JobCommand | TileResultCommand;

// Worker messages.

export interface Heartbeat {
  type: "heartbeat";
}

export interface TileResult {
  type: "result";
  job: string;
  tile: number;
  /** Values text, as in TileResultCommand. */
  iterations: string;
}

/** What a worker sends a coordinator. */
export type WorkerMessage = Heartbeat | TileResult;

export interface Assign {
  type: "assign";
  job: JobSpec;
  tile: number;
}

export interface LeaderHint {
  type: "leader";
  leader: string | null;
}

/** What a coordinator sends a worker. */
export type CoordinatorReply = Assign | LeaderHint;

/** Anything sent between a worker and a coordinator, either way. */
export type WorkerChannelMessage = WorkerMessage | CoordinatorReply;
