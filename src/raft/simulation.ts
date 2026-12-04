// Test helper: coordinators running Raft on the simulated transport, with
// crashes, restarts and a safety check after every step.
import type { Message } from "../protocol/messages.js";
import type { NodeId } from "../transport/transport.js";
import { SimulatedClock } from "../transport/clock.js";
import { seededRandom } from "../transport/random.js";
import { SimulatedTransport } from "../transport/simulated.js";
import { Raft, type Outbound } from "./raft.js";
import { SafetyChecker } from "./safety.js";
import { MemoryStore } from "./store.js";

export const COORDINATORS = ["a", "b", "c"];

export function simulateCluster(seed: number, ids: NodeId[] = COORDINATORS) {
  const clock = new SimulatedClock();
  const transport = new SimulatedTransport<Message>({ clock, random: seededRandom(seed) });
  const checker = new SafetyChecker();
  const crashed = new Set<NodeId>();
  /** Every coordinator that has been leader, by term. */
  const leadersByTerm = new Map<number, Set<NodeId>>();
  const rafts = new Map<NodeId, Raft>();
  const stores = new Map(ids.map((id) => [id, new MemoryStore()]));
  const cancelTimers = new Map<NodeId, () => void>();
  const endpoints = new Map<NodeId, { send(to: NodeId, message: Message): void }>();
  let starts = 0;

  /** Hands a step's messages to the transport and sets the coordinator's next timer. */
  const run = (id: NodeId, out: Outbound[]) => {
    if (crashed.has(id)) return;
    const raft = rafts.get(id)!;
    for (const { to, message } of out) endpoints.get(id)!.send(to, message);
    checker.check(clock.now(), [...rafts.values()]);
    if (raft.role === "leader") {
      const leaders = leadersByTerm.get(raft.currentTerm) ?? new Set();
      leadersByTerm.set(raft.currentTerm, leaders.add(id));
    }
    cancelTimers.get(id)?.();
    const cancel = clock.setTimer(raft.deadline - clock.now(), () => run(id, raft.tick(clock.now())));
    cancelTimers.set(id, cancel);
  };

  /** Starts a coordinator from whatever its store holds. */
  const start = (id: NodeId) => {
    const random = seededRandom(seed * 101 + starts++);
    rafts.set(id, new Raft({ id, coordinators: ids, random, store: stores.get(id)!, now: clock.now() }));
    run(id, []);
  };

  for (const id of ids) {
    endpoints.set(
      id,
      transport.join(id, (_from, message) => {
        if (!crashed.has(id)) run(id, rafts.get(id)!.receive(clock.now(), message));
      }),
    );
  }
  ids.forEach(start);

  const live = () => [...rafts].filter(([id]) => !crashed.has(id)).map(([, raft]) => raft);
  return {
    clock,
    transport,
    rafts,
    leadersByTerm,
    /** Safety violations seen so far: empty if Raft is safe. */
    violations: checker.violations,
    crashed: (id: NodeId) => crashed.has(id),
    /** Stops a coordinator: it no longer receives messages or keeps time. */
    crash(id: NodeId) {
      crashed.add(id);
      cancelTimers.get(id)?.();
    },
    /** Starts a crashed coordinator again from its store; its volatile state is lost. */
    restart(id: NodeId) {
      crashed.delete(id);
      start(id);
    },
    /** Live coordinators that think they lead, in the highest term first. */
    leaders: () =>
      live()
        .filter((raft) => raft.role === "leader")
        .sort((x, y) => y.currentTerm - x.currentTerm),
  };
}
