// The message feed behind the dashboard's network view: which messages went
// between which nodes. Coordinators and workers note what they send; the
// supervisor merges the notes and passes them on to the dashboard.
//
// Heavy traffic (heartbeats, appends, leases, results) is aggregated to one
// event per kind and link with a count, so the feed stays bounded however
// busy the cluster is. Election messages are kept one by one, in order, so a
// viewer at 0.1x can follow an election message by message.
import type { Message, WorkerChannelMessage } from "../protocol/messages.js";

export const MESSAGE_KINDS = [
  "heartbeat",
  "pre-vote-request",
  "pre-vote",
  "vote-request",
  "vote",
  "append",
  "lease",
  "result",
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** `count` messages of one kind from one node to another. */
export interface MessageEvent {
  kind: MessageKind;
  from: string;
  to: string;
  count: number;
}

/** Kinds kept one by one and labelled in flight: an election and the pre-vote before it. */
export const ELECTION_KINDS: ReadonlySet<MessageKind> = new Set(["pre-vote-request", "pre-vote", "vote-request", "vote"]);

/**
 * Election messages kept between drains. Raft sends a handful per election, so
 * this is only reached if something floods; past it they are counted, not dropped.
 */
export const ELECTION_EVENTS_KEPT = 1000;

/** A message's kind, or undefined for messages the view leaves out (append replies, leader hints). */
export function kindOf(message: Message | WorkerChannelMessage): MessageKind | undefined {
  switch (message.type) {
    case "vote-request":
      return "vote-request";
    case "vote-reply":
      return "vote";
    case "pre-vote-request":
      return "pre-vote-request";
    case "pre-vote-reply":
      return "pre-vote";
    case "append-entries-request":
      return message.entries.length === 0 ? "heartbeat" : "append";
    case "heartbeat":
      return "heartbeat";
    case "assign":
      return "lease";
    case "result":
      return "result";
    default:
      return undefined;
  }
}

export class MessageFeed {
  /** Election messages in the order sent. */
  #election: MessageEvent[] = [];
  /** Everything else, one event per kind and link. */
  #counted = new Map<string, MessageEvent>();

  add(kind: MessageKind, from: string, to: string, count = 1): void {
    if (!(count >= 1)) return;
    if (ELECTION_KINDS.has(kind)) {
      const last = this.#election.at(-1);
      if (this.#election.length < ELECTION_EVENTS_KEPT) return void this.#election.push({ kind, from, to, count });
      // Full: fold into the last event rather than lose it.
      if (last) last.count += count;
      return;
    }
    const key = `${kind}\n${from}\n${to}`;
    const event = this.#counted.get(key);
    if (event) event.count += count;
    else this.#counted.set(key, { kind, from, to, count });
  }

  /** Adds events from another feed's drain. */
  merge(events: readonly MessageEvent[]): void {
    for (const { kind, from, to, count } of events) this.add(kind, from, to, count);
  }

  /** The events since the last drain: election messages one by one, then the aggregated rest. */
  drain(): MessageEvent[] {
    const events = [...this.#election, ...this.#counted.values()];
    this.#election = [];
    this.#counted = new Map();
    return events;
  }
}

/** Events from an untrusted source (a node process), checked and bounded; malformed ones are dropped. */
export function parseMessageEvents(value: unknown, max = ELECTION_EVENTS_KEPT * 2): MessageEvent[] {
  if (!Array.isArray(value)) return [];
  const events: MessageEvent[] = [];
  for (const item of value.slice(0, max) as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const { kind, from, to, count } = item as Record<string, unknown>;
    if (!MESSAGE_KINDS.includes(kind as MessageKind) || typeof from !== "string" || typeof to !== "string") continue;
    if (from.length > 64 || to.length > 64 || !Number.isInteger(count) || (count as number) < 1) continue;
    events.push({ kind: kind as MessageKind, from, to, count: count as number });
  }
  return events;
}
