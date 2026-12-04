# Stack: TypeScript on Node 22, WebSockets, one language everywhere

Crowd Computer needs coordinators and workers as separate processes on one
laptop, browser workers later, and a live dashboard. We use TypeScript on Node 22
(ESM, strict) with vitest and tsx, WebSockets (`ws`) between nodes, and React with
Vite for the dashboard later, so that protocol types, the worker core and the jobs
are shared by Node workers, browser workers and the dashboard.

## Considered options

- Go or Rust: better suited to Raft and compute, but browser workers and the
  dashboard would need a second language or a WebAssembly build.
- HTTP or gRPC between nodes: browsers cannot be gRPC or HTTP servers without
  extra layers, while a WebSocket gives both directions over one connection.

## Consequences

- Mandelbrot tiles compute slower than in native code, which is acceptable for a
  project about the distributed machinery.
- CPU-bound work blocks Node's event loop, so a worker busy with a tile can miss
  heartbeats unless the worker design accounts for it.
- Raft is written here, as a pure module, and not taken from a library: it is
  part of what the project shows.
