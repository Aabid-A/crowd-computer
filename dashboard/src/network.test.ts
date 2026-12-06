import { describe, expect, it } from "vitest";
import { Flights, layout, MAX_DOTS, menuPlace, TRAVEL_MS } from "./network.js";

const vote = (from: string, to: string) => ({ kind: "vote" as const, from, to, count: 1 });
const beat = (count = 1) => ({ kind: "heartbeat" as const, from: "a", to: "b", count });

describe("network view", () => {
  it("places coordinators above workers, inside the canvas", () => {
    const places = layout(["a", "b", "c"], ["w1", "w2", "w3", "w4"], 600, 300);
    for (const point of places.values()) {
      expect(point.x).toBeGreaterThan(0);
      expect(point.x).toBeLessThan(600);
    }
    expect(places.get("a")!.y).toBeLessThan(places.get("w1")!.y);
    expect(places.get("b")!.y).toBeLessThan(places.get("a")!.y);
    expect(new Set([...places.values()].map((p) => `${p.x},${p.y}`)).size).toBe(7);
  });

  it("stretches each trip with slow motion: 4 s at 0.1x", () => {
    const flights = new Flights();
    flights.add([beat()], 0, 0.1);
    expect(flights.at(TRAVEL_MS * 10 - 1)[0]?.progress).toBeCloseTo(1, 2);
    expect(flights.at(TRAVEL_MS * 10)).toEqual([]);
  });

  it("gives every election message its own dot, one after another", () => {
    const flights = new Flights();
    flights.add([vote("b", "a"), vote("c", "a"), vote("b", "c")], 0, 1);
    expect(flights.size).toBe(3);
    const starts = flights.at(TRAVEL_MS / 2).map((dot) => dot.start);
    expect(starts).toEqual([...starts].sort((x, y) => x - y));
    expect(new Set(starts).size).toBe(3);
  });

  it("folds heavy traffic into one dot per link per third of a trip, carrying the count", () => {
    const flights = new Flights();
    flights.add([beat()], 0, 1);
    flights.add([beat(), beat()], 50, 1);
    flights.add([beat()], TRAVEL_MS / 3, 1);
    expect(flights.at(TRAVEL_MS / 3).map((dot) => dot.count)).toEqual([1, 3]);
  });

  it("keeps at most MAX_DOTS in flight, never dropping election dots", () => {
    const flights = new Flights();
    flights.add([vote("b", "a")], 0, 1);
    for (let n = 0; n < MAX_DOTS + 100; n++) flights.add([{ kind: "result", from: `w${n}`, to: "a", count: 1 }], 0, 1);
    expect(flights.size).toBe(MAX_DOTS);
    expect(flights.at(1).some((dot) => dot.kind === "vote")).toBe(true);
  });

  it("opens a node's menu beside a coordinator and above a worker, on the side with room", () => {
    const canvas = { width: 1000, height: 500 };
    expect(menuPlace({ x: 200, y: 160 }, "coordinator", canvas)).toEqual({ left: 232, top: 136 });
    expect(menuPlace({ x: 800, y: 160 }, "coordinator", canvas)).toEqual({ right: 232, top: 136 });
    expect(menuPlace({ x: 40, y: 460 }, "worker", canvas)).toEqual({ left: 10, bottom: 78 });
    expect(menuPlace({ x: 960, y: 460 }, "worker", canvas)).toEqual({ right: 10, bottom: 78 });
  });
});
