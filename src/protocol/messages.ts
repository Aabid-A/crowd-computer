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

export type Message = VoteRequest | VoteReply | AppendEntriesRequest | AppendEntriesReply;
