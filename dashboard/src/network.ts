// The network view's model: where each node sits, and the message dots in
// flight between them. Pure, so it is tested without a browser
// (network.test.ts); NetworkPanel.tsx draws it.
import type { MessageEvent, MessageKind } from "../../src/chaos/message-feed.js";

export interface Point {
  x: number;
  y: number;
}

/** Coordinators on an arc across the top, workers in a row along the bottom. */
export function layout(coordinators: readonly string[], workers: readonly string[], width: number, height: number): Map<string, Point> {
  const places = new Map<string, Point>();
  const pad = 40;
  const spread = (count: number, n: number) => (count <= 1 ? width / 2 : pad + ((width - 2 * pad) * n) / (count - 1));
  coordinators.forEach((id, n) => {
    const x = coordinators.length <= 1 ? width / 2 : width * 0.2 + ((width * 0.6) * n) / (coordinators.length - 1);
    // The middle coordinator sits highest, so every link between them shows.
    const lift = coordinators.length > 2 && n > 0 && n < coordinators.length - 1 ? height * 0.12 : 0;
    places.set(id, { x, y: height * 0.32 - lift });
  });
  workers.forEach((id, n) => places.set(id, { x: spread(workers.length, n), y: height - pad }));
  return places;
}

/** Each node's button over the canvas: at least 44px each way, covering what is drawn. */
export const NODE_HIT = { coordinator: { width: 48, height: 48 }, worker: { width: 60, height: 44 } } as const;
/** A node's menu stays this far from the canvas edge. */
const MENU_MARGIN = 8;

/**
 * Where a node's menu sits, as CSS offsets in the canvas: beside a
 * coordinator, on the side with more room, and above a worker, since workers
 * sit along the bottom. Anchored by the edge nearest the node, so the menu
 * needs no measuring.
 */
export function menuPlace(node: Point, kind: keyof typeof NODE_HIT, canvas: { width: number; height: number }): Record<string, number> {
  const hit = NODE_HIT[kind];
  const gap = hit.width / 2 + MENU_MARGIN;
  if (kind === "coordinator") {
    const top = Math.max(MENU_MARGIN, node.y - hit.height / 2);
    return node.x <= canvas.width / 2 ? { left: node.x + gap, top } : { right: canvas.width - node.x + gap, top };
  }
  // Clear of the DOWN or LIAR pill drawn above a worker.
  const bottom = canvas.height - node.y + hit.height / 2 + 2 * MENU_MARGIN;
  return node.x <= canvas.width / 2 ? { left: Math.max(MENU_MARGIN, node.x - hit.width / 2), bottom } : { right: Math.max(MENU_MARGIN, canvas.width - node.x - hit.width / 2), bottom };
}

/** How long a dot takes from one node to the next at 1x. Slow motion stretches it: 4 s at 0.1x. */
export const TRAVEL_MS = 400;
/** Dots in flight at most; the oldest heavy-traffic dots give way first. */
export const MAX_DOTS = 300;

const ELECTION: ReadonlySet<MessageKind> = new Set(["vote-request", "vote"]);

export interface Dot {
  kind: MessageKind;
  from: string;
  to: string;
  /** Messages this dot stands for. */
  count: number;
  start: number;
  duration: number;
}

/**
 * Dots in flight, from the feed's events. Election messages each get their own
 * dot, queued a little apart so a viewer can tell them apart; other kinds get
 * at most one dot per link per third of a trip, carrying the count of the
 * messages they stand for.
 */
export class Flights {
  #dots: Dot[] = [];
  /** Per kind and link: when its last dot left, and messages not yet shown. */
  #links = new Map<string, { last: number; owed: number }>();
  /** When the next election dot may leave, so a burst leaves one after another. */
  #nextElection = 0;

  add(events: readonly MessageEvent[], now: number, speed: number): void {
    const duration = TRAVEL_MS / speed;
    for (const event of events) {
      if (ELECTION.has(event.kind)) {
        const start = Math.max(now, this.#nextElection);
        this.#nextElection = start + duration / 6;
        this.#dots.push({ ...event, start, duration });
        continue;
      }
      const key = `${event.kind}\n${event.from}\n${event.to}`;
      const link = this.#links.get(key) ?? { last: -Infinity, owed: 0 };
      link.owed += event.count;
      if (now - link.last >= duration / 3) {
        this.#dots.push({ ...event, count: link.owed, start: now, duration });
        link.last = now;
        link.owed = 0;
      }
      this.#links.set(key, link);
    }
    if (this.#dots.length > MAX_DOTS) {
      const excess = this.#dots.length - MAX_DOTS;
      let dropped = 0;
      this.#dots = this.#dots.filter((dot) => ELECTION.has(dot.kind) || dropped++ >= excess);
    }
  }

  /** The dots on their way at `now`, with how far along each is, 0 to 1. Forgets those that arrived. */
  at(now: number): (Dot & { progress: number })[] {
    this.#dots = this.#dots.filter((dot) => now < dot.start + dot.duration);
    return this.#dots.filter((dot) => now >= dot.start).map((dot) => ({ ...dot, progress: (now - dot.start) / dot.duration }));
  }

  get size(): number {
    return this.#dots.length;
  }
}
