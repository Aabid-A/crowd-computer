import type { LogEntry, Message } from "./messages.js";

export type ParseResult = { ok: true; message: Message } | { ok: false; error: string };

class Malformed extends Error {}

type Fields = Record<string, unknown>;

/** Checks a decoded JSON value from the network against docs/PROTOCOL.md. */
export function parseMessage(value: unknown): ParseResult {
  try {
    return { ok: true, message: readMessage(value) };
  } catch (error) {
    if (error instanceof Malformed) return { ok: false, error: error.message };
    throw error;
  }
}

function readMessage(value: unknown): Message {
  const fields = readObject(value, "message");
  switch (fields["type"]) {
    case "vote-request": {
      expectFields(fields, ["lastLogIndex", "lastLogTerm"]);
      const envelope = readEnvelope(fields);
      const [lastLogIndex, lastLogTerm] = readPosition(fields, "lastLogIndex", "lastLogTerm");
      if (lastLogTerm >= envelope.term) throw new Malformed("lastLogTerm must be lower than term");
      return { type: "vote-request", ...envelope, lastLogIndex, lastLogTerm };
    }
    case "vote-reply":
      expectFields(fields, ["voteGranted"]);
      return {
        type: "vote-reply",
        ...readEnvelope(fields),
        voteGranted: readBoolean(fields, "voteGranted"),
      };
    case "append-entries-request": {
      expectFields(fields, ["prevLogIndex", "prevLogTerm", "entries", "leaderCommit"]);
      const envelope = readEnvelope(fields);
      const [prevLogIndex, prevLogTerm] = readPosition(fields, "prevLogIndex", "prevLogTerm");
      if (prevLogTerm > envelope.term) throw new Malformed("prevLogTerm must not be above term");
      return {
        type: "append-entries-request",
        ...envelope,
        prevLogIndex,
        prevLogTerm,
        entries: readEntries(fields["entries"], prevLogTerm, envelope.term),
        leaderCommit: readInteger(fields, "leaderCommit", 0),
      };
    }
    case "append-entries-reply": {
      const success = readBoolean(fields, "success");
      expectFields(fields, success ? ["success", "matchIndex"] : ["success"]);
      const reply = { type: "append-entries-reply" as const, ...readEnvelope(fields) };
      return success
        ? { ...reply, success, matchIndex: readInteger(fields, "matchIndex", 0) }
        : { ...reply, success };
    }
    default:
      throw new Malformed("unknown message type");
  }
}

function readEntries(value: unknown, prevLogTerm: number, messageTerm: number): LogEntry[] {
  if (!Array.isArray(value)) throw new Malformed("entries must be a list");
  const entries: LogEntry[] = [];
  let previousTerm = prevLogTerm;
  // for...of visits the holes of a sparse array, which map() would skip.
  for (const item of value as unknown[]) {
    const at = `entries[${entries.length}]`;
    const fields = readObject(item, at);
    expectKeys(fields, ["term", "command"], `${at}: `);
    const term = readInteger(fields, "term", 1, `${at}: `);
    if (term < previousTerm) throw new Malformed(`${at}: term is lower than the one before it`);
    if (term > messageTerm) throw new Malformed(`${at}: term must not be above the message term`);
    entries.push({ term, command: fields["command"] });
    previousTerm = term;
  }
  return entries;
}

function readObject(value: unknown, name: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Malformed(`${name} must be an object`);
  }
  return value as Fields;
}

/** Requires the fields every message has, plus `own`, and no others. */
function expectFields(fields: Fields, own: string[]): void {
  expectKeys(fields, ["type", "term", "from", ...own]);
}

function expectKeys(fields: Fields, keys: string[], prefix = ""): void {
  for (const key of keys) {
    if (!Object.hasOwn(fields, key) || fields[key] === undefined) {
      throw new Malformed(`${prefix}missing field: ${key}`);
    }
  }
  for (const key of Object.keys(fields)) {
    if (!keys.includes(key)) throw new Malformed(`${prefix}unknown field: ${key}`);
  }
}

function readEnvelope(fields: Fields): { term: number; from: string } {
  const term = readInteger(fields, "term", 1);
  const from = fields["from"];
  if (typeof from !== "string" || from === "") {
    throw new Malformed("from must be a non-empty string");
  }
  return { term, from };
}

/** An index and the term of the log entry there. Both are 0 before the first entry. */
function readPosition(fields: Fields, indexKey: string, termKey: string): [number, number] {
  const index = readInteger(fields, indexKey, 0);
  const term = readInteger(fields, termKey, 0);
  if ((index === 0) !== (term === 0)) {
    throw new Malformed(`${indexKey} and ${termKey} must be both 0 or both above 0`);
  }
  return [index, term];
}

function readInteger(fields: Fields, key: string, min: number, prefix = ""): number {
  const value = fields[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Malformed(`${prefix}${key} must be an integer of at least ${min}`);
  }
  return value;
}

function readBoolean(fields: Fields, key: string): boolean {
  const value = fields[key];
  if (typeof value !== "boolean") throw new Malformed(`${key} must be a boolean`);
  return value;
}
