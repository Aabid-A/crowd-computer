import { describe, expect, it } from "vitest";
import type { Message } from "./messages.js";
import { parseMessage } from "./parse.js";

const voteRequest = {
  type: "vote-request",
  term: 3,
  from: "c1",
  lastLogIndex: 4,
  lastLogTerm: 2,
} satisfies Message;

const voteReply = {
  type: "vote-reply",
  term: 3,
  from: "c2",
  voteGranted: true,
} satisfies Message;

const appendRequest = {
  type: "append-entries-request",
  term: 3,
  from: "c1",
  prevLogIndex: 4,
  prevLogTerm: 2,
  entries: [
    { term: 2, command: null },
    { term: 3, command: { any: ["json"] } },
  ],
  leaderCommit: 4,
} satisfies Message;

const appendSuccess = {
  type: "append-entries-reply",
  term: 3,
  from: "c2",
  success: true,
  matchIndex: 6,
} satisfies Message;

const appendFailure = {
  type: "append-entries-reply",
  term: 3,
  from: "c2",
  success: false,
} satisfies Message;

function accepts(message: Message) {
  const wire: unknown = JSON.parse(JSON.stringify(message));
  expect(parseMessage(wire)).toEqual({ ok: true, message });
}

function rejects(value: unknown, error: string) {
  expect(parseMessage(value)).toEqual({ ok: false, error });
}

function without(message: Message, field: string) {
  return Object.fromEntries(Object.entries(message).filter(([key]) => key !== field));
}

describe("every message", () => {
  const all = [voteRequest, voteReply, appendRequest, appendSuccess, appendFailure];

  it.each(all)("rejects $type with any field missing", (message) => {
    for (const field of Object.keys(message)) {
      expect(parseMessage(without(message, field)).ok, field).toBe(false);
    }
  });

  it.each(all)("rejects $type with an unlisted field", (message) => {
    rejects({ ...message, extra: 1 }, "unknown field: extra");
  });

  it.each(all)("rejects $type with a bad term or sender", (message) => {
    for (const term of [0, -1, 1.5, "3", 2 ** 53]) {
      expect(parseMessage({ ...message, term }).ok, String(term)).toBe(false);
    }
    rejects({ ...message, from: "" }, "from must be a non-empty string");
    rejects({ ...message, from: 1 }, "from must be a non-empty string");
  });

  it.each([null, undefined, 1, "vote-request", []])("rejects %j", (value) => {
    rejects(value, "message must be an object");
  });

  it("rejects an unknown type", () => {
    rejects({ ...voteReply, type: "vote" }, "unknown message type");
  });
});

describe("vote-request", () => {
  it("accepts a candidate with a log, or an empty one", () => {
    accepts(voteRequest);
    accepts({ ...voteRequest, lastLogIndex: 0, lastLogTerm: 0 });
  });

  it("rejects a malformed last log position", () => {
    rejects({ ...voteRequest, lastLogIndex: -1 }, "lastLogIndex must be an integer of at least 0");
    rejects({ ...voteRequest, lastLogIndex: 0 }, "lastLogIndex and lastLogTerm must be both 0 or both above 0");
    rejects({ ...voteRequest, lastLogTerm: 0 }, "lastLogIndex and lastLogTerm must be both 0 or both above 0");
    rejects({ ...voteRequest, lastLogTerm: 3 }, "lastLogTerm must be lower than term");
  });
});

describe("vote-reply", () => {
  it("accepts a granted or refused vote", () => {
    accepts(voteReply);
    accepts({ ...voteReply, voteGranted: false });
  });

  it("rejects a non-boolean vote", () => {
    rejects({ ...voteReply, voteGranted: "true" }, "voteGranted must be a boolean");
  });
});

describe("append-entries-request", () => {
  it("accepts log entries, a heartbeat and the start of the log", () => {
    accepts(appendRequest);
    accepts({ ...appendRequest, entries: [] });
    accepts({ ...appendRequest, prevLogIndex: 0, prevLogTerm: 0 });
  });

  it("rejects a malformed previous log position or commit index", () => {
    rejects({ ...appendRequest, prevLogIndex: 0 }, "prevLogIndex and prevLogTerm must be both 0 or both above 0");
    rejects({ ...appendRequest, prevLogTerm: 4 }, "prevLogTerm must not be above term");
    rejects({ ...appendRequest, leaderCommit: -1 }, "leaderCommit must be an integer of at least 0");
  });

  it.each([
    [{}, "entries must be a list"],
    [[null], "entries[0] must be an object"],
    [new Array(1), "entries[0] must be an object"],
    [[{ command: 1 }], "entries[0]: missing field: term"],
    [[{ term: 2 }], "entries[0]: missing field: command"],
    [[{ term: 2, command: undefined }], "entries[0]: missing field: command"],
    [[{ term: 2, command: 1, index: 5 }], "entries[0]: unknown field: index"],
    [[{ term: 0, command: 1 }], "entries[0]: term must be an integer of at least 1"],
    [[{ term: 1, command: 1 }], "entries[0]: term is lower than the one before it"],
    [[{ term: 3, command: 1 }, { term: 2, command: 1 }], "entries[1]: term is lower than the one before it"],
    [[{ term: 4, command: 1 }], "entries[0]: term must not be above the message term"],
  ])("rejects entries %j", (entries, error) => {
    rejects({ ...appendRequest, entries }, error);
  });
});

describe("append-entries-reply", () => {
  it("accepts success and failure", () => {
    accepts(appendSuccess);
    accepts({ ...appendSuccess, matchIndex: 0 });
    accepts(appendFailure);
  });

  it("rejects a malformed result", () => {
    rejects({ ...appendFailure, success: 0 }, "success must be a boolean");
    rejects({ ...appendFailure, success: true }, "missing field: matchIndex");
    rejects({ ...appendFailure, matchIndex: 6 }, "unknown field: matchIndex");
    rejects({ ...appendSuccess, matchIndex: -1 }, "matchIndex must be an integer of at least 0");
  });
});
