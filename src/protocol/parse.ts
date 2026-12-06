import type {
  Command,
  CoordinatorReply,
  JobSpec,
  LogEntry,
  Message,
  WorkerMessage,
} from "./messages.js";
import { isValuesText } from "./values.js";

export type ParseResult<M = Message> = { ok: true; message: M } | { ok: false; error: string };

/** Limits from docs/PROTOCOL.md that keep a tile result well under the frame limit. */
export const LIMITS = { frameSide: 4096, tileSize: 64, maxIterations: 1000, idLength: 64, workersPerTile: 16 } as const;

class Malformed extends Error {}

type Fields = Record<string, unknown>;

/** Checks a decoded JSON value from the network against docs/PROTOCOL.md. */
export function parseMessage(value: unknown): ParseResult {
  return parseWith(readMessage, value);
}

/** Checks what a worker sent. Workers are untrusted. */
export function parseWorkerMessage(value: unknown): ParseResult<WorkerMessage> {
  return parseWith(readWorkerMessage, value);
}

/** Checks what a coordinator sent a worker. */
export function parseCoordinatorReply(value: unknown): ParseResult<CoordinatorReply> {
  return parseWith(readCoordinatorReply, value);
}

/** Checks a committed log entry's command; other values are not commands. */
export function parseCommand(value: unknown): ParseResult<Command> {
  return parseWith(readCommand, value);
}

function parseWith<M>(read: (value: unknown) => M, value: unknown): ParseResult<M> {
  try {
    return { ok: true, message: read(value) };
  } catch (error) {
    if (error instanceof Malformed) return { ok: false, error: error.message };
    throw error;
  }
}

function readWorkerMessage(value: unknown): WorkerMessage {
  const fields = readObject(value, "message");
  switch (fields["type"]) {
    case "heartbeat":
      expectKeys(fields, ["type"]);
      return { type: "heartbeat" };
    case "result":
      expectKeys(fields, ["type", "job", "tile", "iterations"]);
      return {
        type: "result",
        job: readId(fields, "job"),
        tile: readInteger(fields, "tile", 0),
        iterations: readIterations(fields),
      };
    default:
      throw new Malformed("unknown message type");
  }
}

function readCoordinatorReply(value: unknown): CoordinatorReply {
  const fields = readObject(value, "message");
  switch (fields["type"]) {
    case "assign":
      expectKeys(fields, ["type", "job", "tile"]);
      return { type: "assign", job: readJob(fields["job"]), tile: readInteger(fields, "tile", 0) };
    case "leader": {
      expectKeys(fields, ["type", "leader"]);
      const leader = fields["leader"] === null ? null : readId(fields, "leader");
      return { type: "leader", leader };
    }
    default:
      throw new Malformed("unknown message type");
  }
}

function readCommand(value: unknown): Command {
  const fields = readObject(value, "command");
  switch (fields["type"]) {
    case "job":
      expectKeys(fields, ["type", "job"]);
      return { type: "job", job: readJob(fields["job"]) };
    case "tile-result": {
      expectKeys(fields, ["type", "job", "tile", "workers", "rejected", "iterations"]);
      const workers = readIds(fields, "workers", 2);
      const rejected = readIds(fields, "rejected", 0);
      if (rejected.some((worker) => workers.includes(worker))) throw new Malformed("rejected must not name a worker in workers");
      return {
        type: "tile-result",
        job: readId(fields, "job"),
        tile: readInteger(fields, "tile", 0),
        workers,
        rejected,
        iterations: readIterations(fields),
      };
    }
    default:
      throw new Malformed("unknown command type");
  }
}

function readJob(value: unknown): JobSpec {
  const fields = readObject(value, "job");
  const keys = ["id", "width", "height", "tileSize", "centerX", "centerY", "pixelSize", "maxIterations"];
  const smooth = Object.hasOwn(fields, "smooth");
  if (smooth && fields["smooth"] !== true) throw new Malformed("job: smooth must be true if present");
  expectKeys(fields, smooth ? [...keys, "smooth"] : keys, "job: ");
  const pixelSize = readFinite(fields, "pixelSize");
  if (pixelSize <= 0) throw new Malformed("job: pixelSize must be above 0");
  return {
    id: readId(fields, "id"),
    width: readInteger(fields, "width", 1, "job: ", LIMITS.frameSide),
    height: readInteger(fields, "height", 1, "job: ", LIMITS.frameSide),
    tileSize: readInteger(fields, "tileSize", 1, "job: ", LIMITS.tileSize),
    centerX: readFinite(fields, "centerX"),
    centerY: readFinite(fields, "centerY"),
    pixelSize,
    maxIterations: readInteger(fields, "maxIterations", 1, "job: ", LIMITS.maxIterations),
    ...(smooth && { smooth: true as const }),
  };
}

/** Values text: base64 of at most a full tile of Uint16s. Ranges are for the scheduler, which knows the job. */
function readIterations(fields: Fields): string {
  const value = fields["iterations"];
  if (typeof value !== "string" || !isValuesText(value, LIMITS.tileSize ** 2)) {
    throw new Malformed(`iterations must be values text: base64 of at most ${LIMITS.tileSize ** 2} 16-bit values`);
  }
  return value;
}

/** A list of `min` to `LIMITS.workersPerTile` distinct ids. */
function readIds(fields: Fields, key: string, min: number): string[] {
  const value = fields[key];
  const message = `${key} must be a list of ${min} to ${LIMITS.workersPerTile} distinct ids`;
  if (!Array.isArray(value) || value.length < min || value.length > LIMITS.workersPerTile) throw new Malformed(message);
  const ids: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "string" || item === "" || item.length > LIMITS.idLength || ids.includes(item)) throw new Malformed(message);
    ids.push(item);
  }
  return ids;
}

function readId(fields: Fields, key: string): string {
  const value = fields[key];
  if (typeof value !== "string" || value === "" || value.length > LIMITS.idLength) {
    throw new Malformed(`${key} must be a non-empty string of at most ${LIMITS.idLength} characters`);
  }
  return value;
}

function readFinite(fields: Fields, key: string): number {
  const value = fields[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Malformed(`${key} must be a finite number`);
  return value;
}

function readMessage(value: unknown): Message {
  const fields = readObject(value, "message");
  switch (fields["type"]) {
    case "vote-request":
    case "pre-vote-request": {
      const preVote = fields["type"] === "pre-vote-request";
      expectFields(fields, preVote ? ["round", "lastLogIndex", "lastLogTerm"] : ["lastLogIndex", "lastLogTerm"]);
      const envelope = readEnvelope(fields);
      const [lastLogIndex, lastLogTerm] = readPosition(fields, "lastLogIndex", "lastLogTerm");
      if (lastLogTerm >= envelope.term) throw new Malformed("lastLogTerm must be lower than term");
      const position = { ...envelope, lastLogIndex, lastLogTerm };
      return preVote
        ? { type: "pre-vote-request", ...position, round: readInteger(fields, "round", 0) }
        : { type: "vote-request", ...position };
    }
    case "vote-reply":
      expectFields(fields, ["voteGranted"]);
      return { type: "vote-reply", ...readEnvelope(fields), voteGranted: readBoolean(fields, "voteGranted") };
    case "pre-vote-reply": {
      expectFields(fields, ["proposedTerm", "round", "voteGranted"]);
      // The replier's own term, which can still be 0.
      const envelope = readEnvelope(fields, 0);
      const proposedTerm = readInteger(fields, "proposedTerm", 1);
      const voteGranted = readBoolean(fields, "voteGranted");
      if (voteGranted && proposedTerm <= envelope.term) throw new Malformed("proposedTerm must be above term in a granted pre-vote");
      return { type: "pre-vote-reply", ...envelope, proposedTerm, round: readInteger(fields, "round", 0), voteGranted };
    }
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

function readEnvelope(fields: Fields, minTerm = 1): { term: number; from: string } {
  const term = readInteger(fields, "term", minTerm);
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

function readInteger(fields: Fields, key: string, min: number, prefix = "", max = Number.MAX_SAFE_INTEGER): number {
  const value = fields[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    const range = max === Number.MAX_SAFE_INTEGER ? `of at least ${min}` : `from ${min} to ${max}`;
    throw new Malformed(`${prefix}${key} must be an integer ${range}`);
  }
  return value;
}

function readBoolean(fields: Fields, key: string): boolean {
  const value = fields[key];
  if (typeof value !== "boolean") throw new Malformed(`${key} must be a boolean`);
  return value;
}
