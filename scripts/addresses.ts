// Where the local cluster listens: coordinators talk to each other on one set
// of ports and take workers on another, so a worker can never reach Raft.
export const ADDRESSES = { a: "ws://127.0.0.1:4101", b: "ws://127.0.0.1:4102", c: "ws://127.0.0.1:4103" };
export const WORKER_ADDRESSES = { a: "ws://127.0.0.1:4201", b: "ws://127.0.0.1:4202", c: "ws://127.0.0.1:4203" };
/** The cluster's control socket, for `npm run chaos` and the dashboard; see src/chaos/control.ts. */
export const CONTROL_SOCKET = new URL("../.data/control.sock", import.meta.url).pathname;
/** How often each node started by scripts/cluster.ts reports its state, for `chaos status`. */
export const STATUS_EVERY_MS = 500;
/** Where scripts/cluster.ts serves the dashboard, on 127.0.0.1 only; see src/chaos/dashboard.ts. */
export const DASHBOARD_PORT = 4300;
