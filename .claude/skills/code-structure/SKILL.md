---
name: code-structure
description: Use while building a feature, when deciding where logic belongs, when two flows duplicate the same operation, or before adding a new helper. Encodes Crowd Computer's layout and determinism rules.
---

# Code Structure

## Where things go

Create a folder when its first code lands. Tests sit with the code they test.

| Path | Holds |
|---|---|
| `src/protocol/` | Message types and validation, shared by all nodes |
| `src/raft/` | Election and log replication. Pure: messages in, messages out, no I/O |
| `src/coordinator/` | `membership` (heartbeats, timeouts), `scheduler` (tile assignment, retries, stragglers), `verify` (double-checking untrusted results), `node` (wires raft and scheduler into a process) |
| `src/worker/` | Core loop shared by Node and browser workers |
| `src/jobs/` | The work itself, swappable (Mandelbrot first) |
| `src/transport/` | `websocket` (real) and `simulated` (drop, delay, reorder, partition on command) |
| `src/chaos/` | Scripts that kill, slow, lie and partition |
| `dashboard/` | The visualisation, later |
| `scripts/cluster.ts` | One command to start the cluster |

## Rules

1. **Determinism.** `raft`, `scheduler` and `verify` never read the clock
   (`Date.now`, `new Date`, `performance.now`, timers) or `Math.random`
   directly. Time and randomness are injected, so a whole-cluster run on the
   simulated transport with a fixed seed replays identically.
2. **Protocol changes go through `docs/PROTOCOL.md` first**, then
   `src/protocol/`. Messages from the network are validated there.
3. **`raft` does no I/O.** It knows nothing of sockets, files, jobs or tiles.
   `coordinator/node` moves its messages and applies committed log entries.
4. **Nodes talk through a transport**, so any cluster runs on the real or the
   simulated one without changes.
5. **Worker core stays browser-safe:** no Node-only APIs in `src/worker/` or
   `src/jobs/`.
6. **Search before writing.** Reuse or extend; extract on the second use.
7. **Small diffs.** Don't refactor unrelated code in a feature PR.

## Before finishing

- No duplicated logic you could have reused.
- Names match `GLOSSARY.md`.
- Each failure the change survives has a simulation test.
