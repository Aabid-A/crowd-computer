import { describe, expect, it } from "vitest";
import { ELECTION_EVENTS_KEPT, kindOf, MessageFeed, parseMessageEvents } from "./message-feed.js";

describe("message feed", () => {
  it("names each message by what the network view shows", () => {
    expect(kindOf({ type: "vote-request", term: 2, from: "a", lastLogIndex: 0, lastLogTerm: 0 })).toBe("vote-request");
    expect(kindOf({ type: "vote-reply", term: 2, from: "b", voteGranted: true })).toBe("vote");
    expect(kindOf({ type: "pre-vote-request", term: 2, from: "a", round: 1, lastLogIndex: 0, lastLogTerm: 0 })).toBe("pre-vote-request");
    expect(kindOf({ type: "pre-vote-reply", term: 1, from: "b", proposedTerm: 2, round: 1, voteGranted: false })).toBe("pre-vote");
    const append = { type: "append-entries-request", term: 2, from: "a", prevLogIndex: 0, prevLogTerm: 0, leaderCommit: 0 } as const;
    expect(kindOf({ ...append, entries: [] })).toBe("heartbeat");
    expect(kindOf({ ...append, entries: [{ term: 2, command: null }] })).toBe("append");
    expect(kindOf({ type: "append-entries-reply", term: 2, from: "b", success: false })).toBeUndefined();
    expect(kindOf({ type: "heartbeat" })).toBe("heartbeat");
    expect(kindOf({ type: "result", job: "j", tile: 0, iterations: "" })).toBe("result");
    expect(kindOf({ type: "leader", leader: "a" })).toBeUndefined();
  });

  it("aggregates heavy traffic per kind and link, and keeps election messages one by one in order", () => {
    const feed = new MessageFeed();
    for (let n = 0; n < 500; n++) {
      feed.add("heartbeat", "a", "b");
      feed.add("heartbeat", "a", "c");
    }
    feed.add("vote-request", "b", "a");
    feed.add("vote-request", "b", "c");
    feed.add("vote", "c", "b");
    feed.add("append", "a", "b", 3);
    expect(feed.drain()).toEqual([
      { kind: "vote-request", from: "b", to: "a", count: 1 },
      { kind: "vote-request", from: "b", to: "c", count: 1 },
      { kind: "vote", from: "c", to: "b", count: 1 },
      { kind: "heartbeat", from: "a", to: "b", count: 500 },
      { kind: "heartbeat", from: "a", to: "c", count: 500 },
      { kind: "append", from: "a", to: "b", count: 3 },
    ]);
    expect(feed.drain()).toEqual([]);
  });

  it("stays bounded under a flood of election messages without losing their count", () => {
    const feed = new MessageFeed();
    for (let n = 0; n < ELECTION_EVENTS_KEPT + 50; n++) feed.add("vote", "c", "b");
    const events = feed.drain();
    expect(events).toHaveLength(ELECTION_EVENTS_KEPT);
    expect(events.reduce((sum, event) => sum + event.count, 0)).toBe(ELECTION_EVENTS_KEPT + 50);
  });

  it("merges another feed's events and drops malformed ones from a node", () => {
    const feed = new MessageFeed();
    feed.merge(parseMessageEvents([
      { kind: "lease", from: "a", to: "worker-1", count: 2 },
      { kind: "lease", from: "a", to: "worker-1", count: 1 },
      { kind: "gossip", from: "a", to: "b", count: 1 },
      { kind: "vote", from: "a", to: "b", count: 0 },
      { kind: "vote", from: "x".repeat(65), to: "b", count: 1 },
      null,
    ]));
    expect(feed.drain()).toEqual([{ kind: "lease", from: "a", to: "worker-1", count: 3 }]);
    expect(parseMessageEvents("nope")).toEqual([]);
    expect(parseMessageEvents(Array(10).fill({ kind: "vote", from: "a", to: "b", count: 1 }), 4)).toHaveLength(4);
  });
});
