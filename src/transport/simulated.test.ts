import { describe, expect, it } from "vitest";
import { SimulatedClock } from "./clock.js";
import { seededRandom } from "./random.js";
import { SimulatedTransport } from "./simulated.js";

function cluster(seed = 1, ids = ["a", "b", "c"]) {
  const clock = new SimulatedClock();
  const transport = new SimulatedTransport<number>({ clock, random: seededRandom(seed) });
  const received: string[] = [];
  const nodes = new Map(
    ids.map((id) => [
      id,
      transport.join(id, (from, n) => received.push(`${from}>${id}:${n}@${clock.now()}`)),
    ]),
  );
  const send = (from: string, to: string, n: number) => nodes.get(from)!.send(to, n);
  return { clock, transport, received, send };
}

describe("SimulatedTransport", () => {
  it("delivers only when the clock advances, in the order sent", () => {
    const { clock, received, send } = cluster();
    send("a", "b", 1);
    send("a", "b", 2);
    expect(received).toEqual([]);

    clock.advance(1);

    expect(received).toEqual(["a>b:1@1", "a>b:2@1"]);
  });

  it("gives the receiver a copy, as a network would", () => {
    const clock = new SimulatedClock();
    const transport = new SimulatedTransport<{ n: number }>({ clock, random: seededRandom(1) });
    const got: { n: number }[] = [];
    transport.join("b", (_from, message) => got.push(message));
    const message = { n: 1 };
    transport.join("a", () => {}).send("b", message);
    message.n = 2;

    clock.advance(1);
    got[0]!.n = 3;

    expect(transport.trace.map((event) => event.message)).toEqual([{ n: 1 }, { n: 1 }]);
  });

  it("refuses two nodes with the same id", () => {
    const { transport } = cluster();
    expect(() => transport.join("a", () => {})).toThrow("a");
  });

  it("drops a message to a node that never joined", () => {
    const { clock, transport, send } = cluster();
    send("a", "z", 1);

    clock.advance(1);

    expect(transport.trace.at(-1)).toMatchObject({ type: "dropped", reason: "unknown node" });
  });

  it("drops messages on command, until told to stop", () => {
    const { clock, transport, received, send } = cluster();
    transport.setFaults({ dropRate: 1 });
    send("a", "b", 1);
    transport.setFaults({});
    send("a", "b", 2);

    clock.advance(1);

    expect(received).toEqual(["a>b:2@1"]);
    expect(transport.trace[1]).toMatchObject({ type: "dropped", reason: "fault" });
  });

  it("delays messages on command, without letting later ones overtake", () => {
    const { clock, transport, received, send } = cluster();
    transport.setFaults({ delayMs: 100 });
    send("a", "b", 1);
    transport.setFaults({});
    send("a", "b", 2);
    send("a", "c", 3);

    clock.advance(100);
    expect(received).toEqual(["a>c:3@1"]);
    clock.advance(1);

    expect(received).toEqual(["a>c:3@1", "a>b:1@101", "a>b:2@101"]);
  });

  it("reorders messages on command, losing none", () => {
    const { clock, transport, received, send } = cluster();
    transport.setFaults({ reorderMs: 50 });
    const sent = Array.from({ length: 20 }, (_, n) => n);
    sent.forEach((n) => send("a", "b", n));

    clock.advance(51);

    const order = received.map((line) => Number(line.split(/[:@]/)[1]));
    expect(order).not.toEqual(sent);
    expect([...order].sort((x, y) => x - y)).toEqual(sent);
  });

  it("duplicates messages on command, with the same id, until told to stop", () => {
    const { clock, transport, received, send } = cluster();
    transport.setFaults({ duplicateRate: 1 });
    send("a", "b", 1);
    transport.setFaults({});
    send("a", "b", 2);

    clock.advance(1);

    expect(received).toEqual(["a>b:1@1", "a>b:1@1", "a>b:2@1"]);
    const deliveries = transport.trace.filter((event) => event.type === "delivered").map((event) => event.id);
    expect(deliveries).toEqual([0, 0, 1]);
    expect(() => transport.setFaults({ duplicateRate: 2 })).toThrow("duplicateRate");
  });

  it("partitions the network: only nodes on the same side reach each other", () => {
    const { clock, transport, received, send } = cluster();
    transport.partition(["a"], ["b", "c"]);
    send("a", "b", 1);
    send("c", "a", 2);
    send("b", "c", 3);

    clock.advance(1);

    expect(received).toEqual(["b>c:3@1"]);
  });

  it("keeps unlisted nodes together on their own side of a partition", () => {
    const { clock, transport, received, send } = cluster();
    transport.partition(["a"]);
    send("a", "b", 1);
    send("b", "c", 2);

    clock.advance(1);

    expect(received).toEqual(["b>c:2@1"]);
  });

  it("loses messages in flight when a partition starts", () => {
    const { clock, transport, received, send } = cluster();
    send("a", "b", 1);
    transport.partition(["a"]);

    clock.advance(1);

    expect(received).toEqual([]);
    expect(transport.trace.at(-1)).toMatchObject({ type: "dropped", reason: "partition" });
  });

  it("loses messages in flight across a partition, even if healed before they were due", () => {
    const { clock, transport, received, send } = cluster();
    transport.setFaults({ delayMs: 100 });
    send("a", "b", 1);
    send("b", "c", 2);
    clock.advance(10);
    transport.partition(["a"]);
    expect(transport.trace.at(-1)).toMatchObject({ at: 10, type: "dropped", reason: "partition" });
    clock.advance(10);
    transport.heal();
    transport.setFaults({});
    send("a", "b", 3);

    clock.advance(200);

    expect(received).toEqual(["a>b:3@21", "b>c:2@101"]);
    expect(transport.trace.filter((event) => event.type === "dropped")).toHaveLength(1);
  });

  it.each([
    { dropRate: NaN },
    { dropRate: -0.1 },
    { dropRate: 1.1 },
    { delayMs: NaN },
    { delayMs: -1 },
    { delayMs: Infinity },
    { reorderMs: NaN },
    { reorderMs: -1 },
    { reorderMs: Infinity },
  ])("rejects the invalid fault %o and keeps the current faults", (faults) => {
    const { clock, transport, received, send } = cluster();
    transport.setFaults({ delayMs: 5 });
    expect(() => transport.setFaults(faults)).toThrow(RangeError);
    send("a", "b", 1);

    clock.advance(6);

    expect(received).toEqual(["a>b:1@6"]);
  });

  it("heals a partition: new messages arrive, lost ones stay lost", () => {
    const { clock, transport, received, send } = cluster();
    transport.partition(["a"]);
    send("a", "b", 1);
    transport.heal();
    send("a", "b", 2);

    clock.advance(1);

    expect(received).toEqual(["a>b:2@1"]);
  });
});

function chatter(seed: number) {
  const clock = new SimulatedClock();
  const transport = new SimulatedTransport<{ hops: number }>({ clock, random: seededRandom(seed) });
  const ids = ["a", "b", "c"];
  const nodes = ids.map((id, i) => {
    const node = transport.join(id, (_from, { hops }) => {
      if (hops < 20) node.send(ids[(i + 1) % ids.length]!, { hops: hops + 1 });
    });
    return node;
  });
  transport.setFaults({ dropRate: 0.1, delayMs: 5, reorderMs: 30 });
  for (let n = 0; n < 10; n++) nodes[0]!.send("b", { hops: 0 });
  clock.advance(100);
  transport.partition(["a"]);
  clock.advance(100);
  transport.heal();
  for (let n = 0; n < 10; n++) nodes[2]!.send("a", { hops: 0 });
  clock.advance(2000);
  return transport.trace;
}

describe("replay", () => {
  it("produces an identical message trace from the same seed", () => {
    const first = chatter(42);
    expect(first.length).toBeGreaterThan(100);
    expect(chatter(42)).toEqual(first);
  });

  it("produces a different trace from a different seed", () => {
    expect(chatter(43)).not.toEqual(chatter(42));
  });
});
