// Where the local cluster listens: coordinators talk to each other on one set
// of ports and take workers on another, so a worker can never reach Raft.
export const ADDRESSES = { a: "ws://127.0.0.1:4101", b: "ws://127.0.0.1:4102", c: "ws://127.0.0.1:4103" };
export const WORKER_ADDRESSES = { a: "ws://127.0.0.1:4201", b: "ws://127.0.0.1:4202", c: "ws://127.0.0.1:4203" };
