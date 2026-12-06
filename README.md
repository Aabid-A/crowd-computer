# Crowd Computer

A distributed renderer you can break on purpose. Three coordinators agree on
the work through Raft, which is written from scratch. They split Mandelbrot
frames into tiles for workers that join, leave, slow down and sometimes lie.
It all runs on one laptop, with a live dashboard that shows every message,
vote and tile as it happens.

![The dashboard after a finished zoom: network view, the rendered frame, and controls](docs/screenshots/dashboard-polish/01-finished-frame-clean-1920x1080.png)

Killing the leader at 0.25x speed: the other two coordinators hold an election,
a new leader takes over, and rendering carries on.

![Killing the leader in slow motion](docs/screenshots/dashboard-v2/leader-kill.gif)

## What it does

- **Raft, written by hand.** Leader election, log replication and safe restarts
  follow Figure 2 of the Raft paper. The Raft code takes time and randomness as
  inputs, so seeded simulations can replay a run exactly, and a safety checker
  verifies after every step that each term has at most one leader and that
  committed logs agree.
- **Untrusted workers.** A tile counts only when two different workers return
  byte-identical results. A worker whose result disagrees is caught and gets no
  more tiles. When a worker stalls, its tile goes to another worker.
- **Nothing lost on a crash.** Each coordinator saves its state with fsync
  before it answers. Kill one mid-job and it rejoins from disk; kill the leader
  and the cluster elects another and keeps rendering.
- **Chaos built in.** Kill, restart, slow down or partition any node, make a
  worker lie, add workers, or start a new job, from the dashboard or the
  command line.
- **Slow motion.** Slow the whole cluster down to 0.1x and follow an election
  message by message. Every node changes speed at the same agreed moment, so
  slowing down doesn't trigger an election by itself.

## Run it

Needs Node 22.

```bash
git clone https://github.com/Aabid-A/crowd-computer.git
cd crowd-computer
npm ci
npm run cluster
```

This starts three coordinators and three workers as separate processes and
prints a link like `http://127.0.0.1:4300/?token=…`. Open it. Each run makes a
new token, and the dashboard listens on localhost only.

Click a node in the network view for its actions, press **New job** for a
colour zoom, and drag the speed slider down to watch an election. Ctrl-C stops
everything. Saved state lives in `.data/`; delete it to start fresh.

## Break it from the terminal

In a second terminal, while the cluster runs:

```bash
npm run chaos -- kill a                # kill coordinator a (or b, c, worker-1, …)
npm run chaos -- restart a
npm run chaos -- partition "a|b,c"     # cut a off from b and c
npm run chaos -- heal
npm run chaos -- lie worker-2          # worker-2 returns wrong tiles until "lie worker-2 off"
npm run chaos -- slow worker-1 2000    # 2 s per tile
npm run chaos -- add-worker
npm run chaos -- new-job               # a 4-frame 512x512 Mandelbrot zoom
npm run chaos -- speed 0.25            # slow motion, 0.1 to 1
npm run chaos -- status
```

`npm run worker -- <name>` starts one more worker by hand. Finished frames are
written to `.data/frames/` as PNGs.

## How it fits together

```
           Raft log (job, verified tiles)
   ┌──────────────┬──────────────┐
 coord a  ◀────▶ coord b ◀────▶ coord c        three processes, WebSockets
   └──────────────┴──────┬───────┘
                         │ lease tile / return result
            ┌────────────┼────────────┐
        worker-1     worker-2     worker-3     come and go, may lie
```

- `src/raft/`: Raft itself, with no I/O and no timers.
- `src/coordinator/`: the node that runs Raft over the network, the file store,
  tile scheduling and verification.
- `src/transport/`: a simulated network for tests and the WebSocket one for real
  runs, plus the scaled clock for slow motion.
- `src/protocol/`: message types and validation. See
  [`docs/PROTOCOL.md`](docs/PROTOCOL.md).
- `src/chaos/`, `dashboard/`: the control socket, the dashboard server and the
  React dashboard.

## Tests

```bash
scripts/check.sh
```

This runs the type check and about 550 tests. Many of them are seeded
simulations that crash, partition and restart nodes, and check the Raft safety
properties after every step. The same check runs in CI on every pull request.

## Limits

This is a demo of the distributed machinery, built to run on one machine. It is
not a hosted service.

- Nodes trust each other through one shared token per run, with no TLS.
- The log is never compacted, so long runs keep growing `.data/`.
- Verification stops independent liars, not workers that collude. One liar
  using two connections looks like two workers.

## How it was built

Every change went through an issue, a pull request with tests and screenshots,
and a separate review, with protected `main` and required CI. Coding agents
did the building, following [`AGENTS.md`](AGENTS.md). Terms are in
[`GLOSSARY.md`](GLOSSARY.md) and decisions in [`docs/adr/`](docs/adr/).

## License

MIT. See [`LICENSE`](LICENSE).
