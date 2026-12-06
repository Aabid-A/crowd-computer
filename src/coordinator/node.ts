// One coordinator: Raft, plus membership and the scheduler while it leads.
// `startCoordinator` runs it as a process with a file store, the system clock
// (or one scaled from it) and WebSockets: the only place the real clock and
// Math.random are read.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { LogEntry, Message, WorkerChannelMessage } from "../protocol/messages.js";
import { parseCommand, parseMessage } from "../protocol/parse.js";
import { DEFAULT_TIMING, Raft, type Outbound, type Role, type Timing } from "../raft/raft.js";
import type { Store } from "../raft/store.js";
import type { Clock } from "../transport/clock.js";
import { seededRandom, type Random } from "../transport/random.js";
import type { NodeId, Transport } from "../transport/transport.js";
import { WebSocketTransport } from "../transport/websocket.js";
import { WorkerListener } from "../transport/worker-websocket.js";
import { FileStore } from "./file-store.js";
import { Membership } from "./membership.js";
import { Scheduler, type CommitEvent, type SchedulerAction } from "./scheduler.js";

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

export interface WorkTiming {
  /** How long a worker holds a tile before it may go to another worker. */
  leaseMs: number;
  /** How long the leader waits for a worker's heartbeat before counting it gone. */
  workerTimeoutMs: number;
}

export const DEFAULT_WORK_TIMING: WorkTiming = { leaseMs: 3000, workerTimeoutMs: 2000 };

interface CoordinatorHooks {
  timing?: Timing;
  work?: WorkTiming;
  /** Called after any step that changes role, term or leader. */
  onChange?: (status: CoordinatorStatus) => void;
  /** Called once per log entry, in order, when it commits. */
  onCommit?: (index: number, entry: Readonly<LogEntry>) => void;
  /** Called with what each committed job or tile result changed, such as a finished frame. */
  onJob?: (event: CommitEvent) => void;
  /** Called with each message this coordinator sends another, for the dashboard's network view. */
  onSend?: (to: NodeId, message: Message) => void;
}

export interface CoordinatorOptions extends CoordinatorHooks {
  id: NodeId;
  /** Every coordinator's WebSocket URL, this one included. */
  addresses: Readonly<Record<NodeId, string>>;
  /** Where this coordinator listens for workers, apart from the coordinators' addresses. None by default. */
  workerAddress?: string;
  /** Holds `<id>.json`, the coordinator's saved term, vote and log. */
  dataDir: string;
  /** The secret shared by the cluster's coordinators; see WebSocketTransport. */
  token: string;
  /** Called if the coordinator cannot listen on its address. Throws by default. */
  onListenError?: (address: string, error: Error) => void;
  /** Whether a message may pass from one coordinator to another; a chaos partition. */
  reaches?: (from: NodeId, to: NodeId) => boolean;
  /** The system clock by default; a ScaledClock runs the coordinator in slow motion. */
  clock?: Clock;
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
  workerAddress,
  dataDir,
  token,
  onListenError = (_address, error) => {
    throw error;
  },
  reaches,
  clock = systemClock,
  ...hooks
}: CoordinatorOptions): Coordinator & Pick<CoordinatorCore, "scheduler" | "membership"> & { workerPorts(): Record<NodeId, number> } {
  mkdirSync(dataDir, { recursive: true });
  const transport = new WebSocketTransport<Message>({
    addresses,
    token,
    onListenError: (_id, address, error) => onListenError(address, error),
    ...(reaches && { reaches }),
    parse: (value) => {
      const parsed = parseMessage(value);
      return parsed.ok ? parsed.message : undefined;
    },
  });
  const workers =
    workerAddress === undefined
      ? undefined
      : new WorkerListener({ address: workerAddress, onListenError: (error) => onListenError(workerAddress, error) });
  const coordinator = runCoordinator({
    id,
    coordinators: Object.keys(addresses),
    clock,
    random: seededRandom(Math.floor(Math.random() * 2 ** 32)),
    store: new FileStore(join(dataDir, `${id}.json`)),
    transport,
    ...(workers && { workers }),
    ...hooks,
  });
  return {
    ...coordinator,
    workerPorts: () => workers?.ports() ?? {},
    async stop() {
      coordinator.stop();
      await Promise.all([transport.close(), workers?.close()]);
    },
  };
}

export type CoordinatorCore = Omit<Coordinator, "stop"> & {
  stop(): void;
  readonly scheduler: Scheduler;
  readonly membership: Membership;
};

export interface CoordinatorCoreOptions extends CoordinatorHooks {
  id: NodeId;
  coordinators: NodeId[];
  clock: Clock;
  random: Random;
  store: Store;
  /** Reaches the other coordinators. */
  transport: Transport<Message>;
  /** Reaches workers. Without it the coordinator schedules nothing. */
  workers?: Transport<WorkerChannelMessage>;
}

/**
 * A coordinator on any clock and transports: Raft, plus membership and the
 * scheduler while it leads. Used by `startCoordinator` and by simulations.
 */
export function runCoordinator({
  id,
  coordinators,
  clock,
  random,
  store,
  transport,
  workers,
  timing = DEFAULT_TIMING,
  work = DEFAULT_WORK_TIMING,
  onChange,
  onCommit,
  onJob,
  onSend,
}: CoordinatorCoreOptions): CoordinatorCore {
  const raft = new Raft({ id, coordinators, random, store, now: clock.now(), timing });
  const scheduler = new Scheduler({ random, leaseMs: work.leaseMs });
  const membership = new Membership({ timeoutMs: work.workerTimeoutMs });

  const status = (): CoordinatorStatus => ({
    id,
    role: raft.role,
    term: raft.currentTerm,
    leaderId: raft.leaderId,
    commitIndex: raft.commitIndex,
    log: raft.log,
  });
  /** When each other coordinator was last heard from. */
  const heardAt = new Map<NodeId, number>();
  /**
   * Whether this coordinator heard from a quorum, itself included, within the
   * longest election timeout. A leader cut off by a partition is not, so it
   * stops leasing tiles and sends its workers elsewhere.
   */
  const inQuorum = (now: number) =>
    1 + [...heardAt.values()].filter((at) => now - at <= timing.electionTimeoutMs.max).length >
    coordinators.length / 2;
  let stopped = false;
  let cancelTimer = () => {};
  let lastApplied = 0;
  let last = { role: raft.role, term: raft.currentTerm, leaderId: raft.leaderId };

  /** Sends a step's messages, applies commits, keeps leases and members, and sets the next timer. */
  const run = (out: Outbound[]) => {
    if (stopped) return;
    for (const { to, message } of out) {
      endpoint.send(to, message);
      onSend?.(to, message);
    }
    if (raft.role !== last.role || raft.currentTerm !== last.term || raft.leaderId !== last.leaderId) {
      // Leases and members live on the leader only; a new leader starts afresh.
      if (last.role === "leader") {
        scheduler.clearLeases();
        membership.clear();
      }
      last = { role: raft.role, term: raft.currentTerm, leaderId: raft.leaderId };
      onChange?.(status());
    }
    for (; lastApplied < raft.commitIndex; lastApplied++) {
      const entry = raft.log[lastApplied]!;
      onCommit?.(lastApplied + 1, entry);
      const command = parseCommand(entry.command);
      if (command.ok) for (const event of scheduler.commit(command.message)) onJob?.(event);
    }
    const now = clock.now();
    let deadline = raft.deadline;
    if (raft.role === "leader") {
      for (const worker of membership.expire(now)) scheduler.release(worker);
      scheduler.expire(now);
      deadline = Math.min(deadline, membership.deadline ?? Infinity, scheduler.deadline ?? Infinity);
    }
    cancelTimer();
    cancelTimer = clock.setTimer(deadline - now, () => run(raft.tick(clock.now())));
  };

  const endpoint = transport.join(id, (from, message) => {
    // The transport vouches for who is on the connection; the message must agree.
    if (message.from !== from) return;
    heardAt.set(from, clock.now());
    run(raft.receive(clock.now(), message));
  });

  const workerEndpoint = workers?.join(id, (worker, message) => {
    if (stopped) return;
    const now = clock.now();
    if (raft.role !== "leader" || !inQuorum(now)) {
      const leader = raft.role === "leader" ? null : raft.leaderId;
      if (message.type === "heartbeat") workerEndpoint!.send(worker, { type: "leader", leader });
      return;
    }
    let actions: SchedulerAction[];
    switch (message.type) {
      case "heartbeat":
        membership.heartbeat(now, worker);
        workerEndpoint!.send(worker, { type: "leader", leader: id });
        actions = scheduler.heartbeat(now, worker);
        break;
      case "result":
        membership.heartbeat(now, worker);
        actions = scheduler.result(now, worker, message.job, message.tile, message.iterations);
        break;
      default:
        return;
    }
    for (const action of actions) {
      if (action.type === "assign") workerEndpoint!.send(worker, { type: "assign", job: action.job, tile: action.tile });
      else raft.accept(action.command);
    }
    run([]);
  });
  run([]);

  return {
    id,
    status,
    scheduler,
    membership,
    accept(command) {
      const accepted = raft.accept(command);
      if (accepted) run([]);
      return accepted;
    },
    stop() {
      stopped = true;
      cancelTimer();
    },
  };
}
