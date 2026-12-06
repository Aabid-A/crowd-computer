// Where the local cluster listens: coordinators talk to each other on one set
// of ports and take workers on another, so a worker can never reach Raft.
// CLUSTER_PORT_BASE (4100 by default) moves every port, and CLUSTER_DATA_DIR
// (.data by default) the saved state and control socket, so a second cluster
// can run beside the first.
import { fileURLToPath } from "node:url";

const base = Number(process.env["CLUSTER_PORT_BASE"] ?? 4100);
if (!Number.isInteger(base) || base < 1024 || base > 65_000) throw new RangeError(`CLUSTER_PORT_BASE must be a port from 1024 to 65000, not ${process.env["CLUSTER_PORT_BASE"]}`);
const url = (port: number) => `ws://127.0.0.1:${port}`;

export const ADDRESSES = { a: url(base + 1), b: url(base + 2), c: url(base + 3) };
export const WORKER_ADDRESSES = { a: url(base + 101), b: url(base + 102), c: url(base + 103) };
/** Each coordinator's saved state, frames and the control socket. */
export const DATA_DIR = process.env["CLUSTER_DATA_DIR"] ?? fileURLToPath(new URL("../.data/", import.meta.url));
/** The cluster's control socket, for `npm run chaos` and the dashboard; see src/chaos/control.ts. */
export const CONTROL_SOCKET = `${DATA_DIR.replace(/\/$/, "")}/control.sock`;
/** How often each node started by scripts/cluster.ts reports its state, for `chaos status`. */
export const STATUS_EVERY_MS = 500;
/** Where scripts/cluster.ts serves the dashboard, on 127.0.0.1 only; see src/chaos/dashboard.ts. */
export const DASHBOARD_PORT = base + 200;
