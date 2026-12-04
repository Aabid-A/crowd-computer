// One coordinator as a process: Raft with a file store, the system clock and
// the WebSocket transport. The only place the real clock and Math.random are read.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { LogEntry, Message } from "../protocol/messages.js";
import { parseMessage } from "../protocol/parse.js";
import { Raft, type Outbound, type Role, type Timing } from "../raft/raft.js";
import type { Clock } from "../transport/clock.js";
import { seededRandom } from "../transport/random.js";
import type { NodeId } from "../transport/transport.js";
import { WebSocketTransport } from "../transport/websocket.js";
import { FileStore } from "./file-store.js";

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer(delayMs, run) {
    const timer = setTimeout(run, Math.max(0, delayMs));
    return () => clearTimeout(timer);
  },
};

export interface CoordinatorStatus {
  id: NodeId;
  role: Role;
  term: number;
  leaderId: NodeId | null;
  commitIndex: number;
  log: readonly Readonly<LogEntry>[];
}

export interface CoordinatorOptions {
  id: NodeId;
  /** Every coordinator's WebSocket URL, this one included. */
  addresses: Readonly<Record<NodeId, string>>;
  /** Holds `<id>.json`, the coordinator's saved term, vote and log. */
  dataDir: string;
  /** The secret shared by the cluster's coordinators; see WebSocketTransport. */
  token: string;
  timing?: Timing;
  /** Called after any step that changes role, term or leader. */
  onChange?: (status: CoordinatorStatus) => void;
  /** Called once per log entry, in order, when it commits. */
  onCommit?: (index: number, entry: Readonly<LogEntry>) => void;
  /** Called if the coordinator cannot listen on its address. Throws by default. */
  onListenError?: (address: string, error: Error) => void;
}

export interface Coordinator {
  readonly id: NodeId;
  status(): CoordinatorStatus;
  /** Appends a log entry if this coordinator is the leader; see `Raft.accept`. */
  accept(command: unknown): boolean;
  /** Stops timers and closes its connections, as if the process died. */
  stop(): Promise<void>;
}

export function startCoordinator({
  id,
  addresses,
  dataDir,
  token,
  timing,
  onChange,
  onCommit,
  onListenError = (_address, error) => {
    throw error;
  },
}: CoordinatorOptions): Coordinator {
  mkdirSync(dataDir, { recursive: true });
  const clock = systemClock;
  const store = new FileStore(join(dataDir, `${id}.json`));
  const random = seededRandom(Math.floor(Math.random() * 2 ** 32));
  const raft = new Raft({
    id,
    coordinators: Object.keys(addresses),
    random,
    store,
    now: clock.now(),
    ...(timing && { timing }),
  });
  const transport = new WebSocketTransport<Message>({
    addresses,
    token,
    onListenError: (_id, address, error) => onListenError(address, error),
    parse: (value) => {
      const parsed = parseMessage(value);
      return parsed.ok ? parsed.message : undefined;
    },
  });

  const status = (): CoordinatorStatus => ({
    id,
    role: raft.role,
    term: raft.currentTerm,
    leaderId: raft.leaderId,
    commitIndex: raft.commitIndex,
    log: raft.log,
  });
  let stopped = false;
  let cancelTimer = () => {};
  let lastApplied = 0;
  let last = { role: raft.role, term: raft.currentTerm, leaderId: raft.leaderId };

  /** Sends a step's messages, reports changes and commits, and sets the next timer. */
  const run = (out: Outbound[]) => {
    if (stopped) return;
    for (const { to, message } of out) endpoint.send(to, message);
    if (raft.role !== last.role || raft.currentTerm !== last.term || raft.leaderId !== last.leaderId) {
      last = { role: raft.role, term: raft.currentTerm, leaderId: raft.leaderId };
      onChange?.(status());
    }
    for (; lastApplied < raft.commitIndex; lastApplied++) onCommit?.(lastApplied + 1, raft.log[lastApplied]!);
    cancelTimer();
    cancelTimer = clock.setTimer(raft.deadline - clock.now(), () => run(raft.tick(clock.now())));
  };

  const endpoint = transport.join(id, (from, message) => {
    // The transport vouches for who is on the connection; the message must agree.
    if (message.from !== from) return;
    run(raft.receive(clock.now(), message));
  });
  run([]);

  return {
    id,
    status,
    accept(command) {
      const accepted = raft.accept(command);
      if (accepted) run([]);
      return accepted;
    },
    async stop() {
      stopped = true;
      cancelTimer();
      await transport.close();
    },
  };
}
