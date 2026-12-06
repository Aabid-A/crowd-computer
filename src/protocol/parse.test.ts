import { describe, expect, it } from "vitest";
import type { Message } from "./messages.js";
import { parseCommand, parseCoordinatorReply, parseMessage, parseWorkerMessage } from "./parse.js";
import { encodeValues } from "./values.js";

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

const preVoteRequest = { ...voteRequest, type: "pre-vote-request", round: 7 } satisfies Message;

const preVoteReply = { ...voteReply, type: "pre-vote-reply", proposedTerm: 4, round: 7 } satisfies Message;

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
  const all = [voteRequest, voteReply, preVoteRequest, preVoteReply, appendRequest, appendSuccess, appendFailure];

  it.each(all)("rejects $type with any field missing", (message) => {
    for (const field of Object.keys(message)) {
      expect(parseMessage(without(message, field)).ok, field).toBe(false);
    }
  });

  it.each(all)("rejects $type with an unlisted field", (message) => {
    rejects({ ...message, extra: 1 }, "unknown field: extra");
  });

  it.each(all)("rejects $type with a bad term or sender", (message) => {
    const lowest = message.type === "pre-vote-reply" ? 0 : 1;
    for (const term of [lowest - 1, -1, 1.5, "3", 2 ** 53]) {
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

describe("pre-vote-request", () => {
  it("accepts a log or an empty one, checked like a vote request", () => {
    accepts(preVoteRequest);
    accepts({ ...preVoteRequest, lastLogIndex: 0, lastLogTerm: 0 });
    rejects({ ...preVoteRequest, lastLogTerm: 3 }, "lastLogTerm must be lower than term");
    rejects({ ...preVoteRequest, lastLogIndex: 0 }, "lastLogIndex and lastLogTerm must be both 0 or both above 0");
  });

  it("takes a round of 0 or more, and a vote request takes none", () => {
    accepts({ ...preVoteRequest, round: 0 });
    for (const round of [-1, 1.5, "7", 2 ** 53]) rejects({ ...preVoteRequest, round }, "round must be an integer of at least 0");
    rejects({ ...voteRequest, round: 7 }, "unknown field: round");
  });
});

describe("pre-vote-reply", () => {
  it("accepts a granted or refused pre-vote, from term 0 up", () => {
    accepts(preVoteReply);
    accepts({ ...preVoteReply, voteGranted: false, term: 0 });
    accepts({ ...preVoteReply, voteGranted: false, term: 9 });
    rejects({ ...preVoteReply, proposedTerm: 0 }, "proposedTerm must be an integer of at least 1");
    rejects({ ...preVoteReply, proposedTerm: 3 }, "proposedTerm must be above term in a granted pre-vote");
    rejects({ ...preVoteReply, voteGranted: 1 }, "voteGranted must be a boolean");
    rejects({ ...preVoteReply, round: -1 }, "round must be an integer of at least 0");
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

const job = { id: "j", width: 256, height: 256, tileSize: 32, centerX: -0.5, centerY: 0, pixelSize: 0.01, maxIterations: 255 };

describe("worker messages", () => {
  it("accepts a heartbeat and a result", () => {
    expect(parseWorkerMessage({ type: "heartbeat" })).toEqual({ ok: true, message: { type: "heartbeat" } });
    const result = { type: "result", job: "j", tile: 3, iterations: encodeValues([0, 5, 1000]) };
    expect(parseWorkerMessage(result)).toEqual({ ok: true, message: result });
  });

  it.each([
    [{ type: "heartbeat", from: "a" }, "unknown field: from"],
    [{ type: "vote-request", term: 9, from: "b", lastLogIndex: 0, lastLogTerm: 0 }, "unknown message type"],
    [{ type: "result", job: "j", tile: 0, iterations: [1] }, "iterations must be values text: base64 of at most 4096 16-bit values"],
    [{ type: "result", job: "j", tile: 0, iterations: encodeValues(Array(4097).fill(0)) }, "iterations must be values text: base64 of at most 4096 16-bit values"],
    [{ type: "result", job: "j", tile: 0, iterations: "AQ==" }, "iterations must be values text: base64 of at most 4096 16-bit values"],
    [{ type: "result", job: "j", tile: 0, iterations: "AQI*" }, "iterations must be values text: base64 of at most 4096 16-bit values"],
    [{ type: "result", job: "", tile: 0, iterations: "" }, "job must be a non-empty string of at most 64 characters"],
  ])("rejects %j", (value, error) => {
    expect(parseWorkerMessage(value)).toEqual({ ok: false, error });
  });

  it("accepts an assign and a leader hint from a coordinator", () => {
    expect(parseCoordinatorReply({ type: "assign", job, tile: 0 })).toEqual({ ok: true, message: { type: "assign", job, tile: 0 } });
    expect(parseCoordinatorReply({ type: "leader", leader: null })).toEqual({ ok: true, message: { type: "leader", leader: null } });
    expect(parseCoordinatorReply({ type: "assign", job: { ...job, tileSize: 65 }, tile: 0 })).toEqual({
      ok: false,
      error: "job: tileSize must be an integer from 1 to 64",
    });
  });
});

describe("log entry commands", () => {
  it("reads a job and a tile result, and nothing else", () => {
    expect(parseCommand({ type: "job", job })).toEqual({ ok: true, message: { type: "job", job } });
    const tile = { type: "tile-result", job: "j", tile: 1, workers: ["w1", "w2"], rejected: ["w3"], iterations: encodeValues([2]) };
    expect(parseCommand(tile)).toEqual({ ok: true, message: tile });
    const error = { ok: false, error: "workers must be a list of 2 to 16 distinct ids" };
    expect(parseCommand({ ...tile, workers: ["w1"] })).toEqual(error);
    expect(parseCommand({ ...tile, workers: ["w1", "w1"] })).toEqual(error);
    expect(parseCommand({ ...tile, rejected: ["w2"] })).toEqual({ ok: false, error: "rejected must not name a worker in workers" });
    expect(parseCommand({ elected: "a", term: 3 })).toEqual({ ok: false, error: "unknown command type" });
    expect(parseCommand({ type: "job", job: { ...job, pixelSize: 0 } })).toEqual({ ok: false, error: "job: pixelSize must be above 0" });
    expect(parseCommand({ type: "job", job: { ...job, smooth: true } })).toEqual({ ok: true, message: { type: "job", job: { ...job, smooth: true } } });
    expect(parseCommand({ type: "job", job: { ...job, smooth: false } })).toEqual({ ok: false, error: "job: smooth must be true if present" });
  });
});
