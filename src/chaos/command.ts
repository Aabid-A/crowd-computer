// Chaos commands: what `npm run chaos` and the dashboard can ask of a running
// cluster, and the partition filter the real transports apply.

export type ChaosCommand =
  /** Kills a coordinator or worker with SIGKILL. It stays down until restarted. */
  | { type: "kill"; node: string }
  /** Starts a coordinator or worker the cluster started before and is now down. */
  | { type: "restart"; node: string }
  /** Starts one more worker. */
  | { type: "add-worker" }
  /** Submits a new job: a Mandelbrot zoom, several frames. */
  | { type: "new-job" }
  /** Makes a worker take `ms` per tile. */
  | { type: "slow"; worker: string; ms: number }
  /** Makes a worker return wrong results, or right ones again. */
  | { type: "lie"; worker: string; on: boolean }
  /** Drops traffic between nodes in different groups. Nodes in no group reach everyone. */
  | { type: "partition"; groups: string[][] }
  /** Ends any partition. */
  | { type: "heal" }
  /** Runs every node's clock at `scale` times real time, from 0.1 (slow motion) to 1. */
  | { type: "speed"; scale: number }
  /** Asks for the cluster's state; changes nothing. */
  | { type: "status" };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export const USAGE = [
  "kill <node>",
  "restart <node>",
  "add-worker",
  "new-job   a colour Mandelbrot zoom, several frames",
  "slow <worker> <ms per tile>",
  "lie <worker> [on|off]",
  "partition <group>|<group>...   e.g. a|b,c,worker-1",
  "heal",
  "speed <0.1 to 1>   e.g. speed 0.25 for slow motion",
  "status",
].join("\n");

/** The slowest and fastest speeds a cluster runs at. */
export const SPEED = { min: 0.1, max: 1 };

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Parses command-line words, such as `["partition", "a|b,c"]`. */
export function parseChaosArgs(args: readonly string[]): Parsed<ChaosCommand> {
  const [verb, ...rest] = args;
  const fail = (error: string): Parsed<ChaosCommand> => ({ ok: false, error });
  const named = (name: string | undefined) => name !== undefined && NAME.test(name);
  switch (verb) {
    case "kill":
    case "restart":
      return rest.length === 1 && named(rest[0]) ? { ok: true, value: { type: verb, node: rest[0]! } } : fail(`usage: ${verb} <node>`);
    case "slow": {
      const ms = Number(rest[1]);
      if (rest.length !== 2 || !named(rest[0]) || !Number.isInteger(ms) || ms < 0 || ms > 60_000) {
        return fail("usage: slow <worker> <ms per tile, 0 to 60000>");
      }
      return { ok: true, value: { type: "slow", worker: rest[0]!, ms } };
    }
    case "lie": {
      const mode = rest[1] ?? "on";
      if (rest.length < 1 || rest.length > 2 || !named(rest[0]) || (mode !== "on" && mode !== "off")) {
        return fail("usage: lie <worker> [on|off]");
      }
      return { ok: true, value: { type: "lie", worker: rest[0]!, on: mode === "on" } };
    }
    case "partition": {
      const groups = rest.join("").split("|").map((group) => group.split(",").filter(Boolean));
      const names = groups.flat();
      if (groups.length < 2 || groups.some((group) => group.length === 0) || !names.every(named) || new Set(names).size !== names.length) {
        return fail("usage: partition <group>|<group>..., each group a comma-separated list of distinct nodes");
      }
      return { ok: true, value: { type: "partition", groups } };
    }
    case "speed": {
      const scale = Number(rest[0]);
      if (rest.length !== 1 || !(scale >= SPEED.min && scale <= SPEED.max)) return fail(`usage: speed <${SPEED.min} to ${SPEED.max}>`);
      return { ok: true, value: { type: "speed", scale } };
    }
    case "heal":
    case "status":
    case "add-worker":
    case "new-job":
      return rest.length === 0 ? { ok: true, value: { type: verb } } : fail(`usage: ${verb}`);
    default:
      return fail(`unknown command\n${USAGE}`);
  }
}

/** Checks a command decoded from JSON, as sent to the control socket. */
export function parseChaosCommand(value: unknown): Parsed<ChaosCommand> {
  if (typeof value !== "object" || value === null) return { ok: false, error: "a command must be an object" };
  const command = value as Record<string, unknown>;
  const { node, worker, ms, on, scale } = command;
  const words = (): string[] | undefined => {
    switch (command["type"]) {
      case "kill":
      case "restart":
        return typeof node === "string" ? [command["type"], node] : undefined;
      case "slow":
        return typeof worker === "string" && typeof ms === "number" ? ["slow", worker, String(ms)] : undefined;
      case "lie":
        return typeof worker === "string" && typeof on === "boolean" ? ["lie", worker, on ? "on" : "off"] : undefined;
      case "speed":
        return typeof scale === "number" ? ["speed", String(scale)] : undefined;
      case "partition": {
        const groups = command["groups"];
        if (!Array.isArray(groups) || !groups.every((group) => Array.isArray(group) && group.every((name) => typeof name === "string" && NAME.test(name)))) return undefined;
        return ["partition", (groups as string[][]).map((group) => group.join(",")).join("|")];
      }
      case "heal":
      case "status":
      case "add-worker":
      case "new-job":
        return [command["type"]];
      default:
        return undefined;
    }
  };
  const args = words();
  return args ? parseChaosArgs(args) : { ok: false, error: "unknown or malformed command" };
}

/** The partition the real transports apply: whether `from` reaches `to`. */
export class PartitionFilter {
  #sides = new Map<string, number>();

  set(groups: readonly string[][]): void {
    this.#sides = new Map(groups.flatMap((group, side) => group.map((name) => [name, side])));
  }

  heal(): void {
    this.#sides.clear();
  }

  reaches = (from: string, to: string): boolean => {
    const a = this.#sides.get(from);
    const b = this.#sides.get(to);
    return a === undefined || b === undefined || a === b;
  };
}
