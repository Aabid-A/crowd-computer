// A cluster-wide speed change. The supervisor stamps it with an instant on the
// shared base clock (the system clock: every node runs on this laptop) a
// little ahead, and every node switches its scaled clock at that instant.
//
// Switching each node when its message arrives let the leader and followers
// run at different speeds for as long as the messages were apart, which can
// be 100 ms or more when a node's event loop is busy (a store fsync): a
// follower still on the faster clock then timed out waiting for a leader that
// had already slowed down, or followers that sped up first timed out on a
// leader still running slow, and an election followed.
import type { ScaledClock } from "../transport/clock.js";
import { SPEED } from "./command.js";

export interface SpeedChange {
  scale: number;
  /** When to switch, in base-clock milliseconds. */
  at: number;
}

/** How far ahead of the supervisor's clock a change takes effect: longer than a node takes to hear of it. */
export const SWITCH_LEAD_MS = 500;

/** The change the supervisor sends every node, made at base time `now`. */
export function speedChange(scale: number, now: number): SpeedChange {
  return { scale, at: now + SWITCH_LEAD_MS };
}

/**
 * Applies a change on a node when its message arrives: at the agreed instant,
 * or at once if the message came later than that.
 */
export function applySpeed(clock: ScaledClock, change: SpeedChange): void {
  clock.setScale(change.scale, change.at);
}

/** Carries the cluster's speed to a node the supervisor starts, so it starts on it. */
export const SPEED_VARIABLE = "CLUSTER_SPEED";

/** The speed a starting node runs at: from SPEED_VARIABLE if valid, else 1. */
export function startingSpeed(env: Record<string, string | undefined>): number {
  const scale = Number(env[SPEED_VARIABLE]);
  return scale >= SPEED.min && scale <= SPEED.max ? scale : 1;
}
