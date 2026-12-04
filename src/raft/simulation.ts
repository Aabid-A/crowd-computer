// Test helper: three coordinators running Raft on the simulated transport.
import type { Message } from "../protocol/messages.js";
import type { NodeId } from "../transport/transport.js";
import { SimulatedClock } from "../transport/clock.js";
import { seededRandom } from "../transport/random.js";
import { SimulatedTransport } from "../transport/simulated.js";
import { Raft, type Outbound } from "./raft.js";

export const COORDINATORS = ["a", "b", "c"];

export function simulateCluster(seed: number, ids: NodeId[] = COORDINATORS) {
  const clock = new SimulatedClock();
  const transport = new SimulatedTransport<Message>({ clock, random: seededRandom(seed) });
  const crashed = new Set<NodeId>();
  /** Every coordinator that has been leader, by term. */
  const leadersByTerm = new Map<number, Set<NodeId>>();
  const rafts = new Map<NodeId, Raft>();
  const cancelTimers = new Map<NodeId, () => void>();

  ids.forEach((id, i) => {
    const raft = new Raft({ id, coordinators: ids, random: seededRandom(seed * 101 + i), now: 0 });
    rafts.set(id, raft);
    const endpoint = transport.join(id, (_from, message) => {
      if (!crashed.has(id)) run(raft.receive(clock.now(), message));
    });
    const run = (out: Outbound[]) => {
      if (crashed.has(id)) return;
      for (const { to, message } of out) endpoint.send(to, message);
      if (raft.role === "leader") {
        const leaders = leadersByTerm.get(raft.currentTerm) ?? new Set();
        leadersByTerm.set(raft.currentTerm, leaders.add(id));
      }
      cancelTimers.get(id)?.();
      const cancel = clock.setTimer(raft.deadline - clock.now(), () => run(raft.tick(clock.now())));
      cancelTimers.set(id, cancel);
    };
    run([]);
  });

  const live = () => [...rafts].filter(([id]) => !crashed.has(id)).map(([, raft]) => raft);
  return {
    clock,
    transport,
    rafts,
    leadersByTerm,
    /** Stops a coordinator: it no longer receives messages or keeps time. */
    crash(id: NodeId) {
      crashed.add(id);
      cancelTimers.get(id)?.();
    },
    /** Live coordinators that think they lead, in the highest term first. */
    leaders: () =>
      live()
        .filter((raft) => raft.role === "leader")
        .sort((x, y) => y.currentTerm - x.currentTerm),
  };
}
