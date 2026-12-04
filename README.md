# Crowd Computer

A distributed renderer: three Raft coordinators split Mandelbrot frames into
tiles for workers that come, go and sometimes lie, all runnable on one laptop.

## Stack

TypeScript on Node 22 (ESM, strict), vitest, tsx. Nodes talk over WebSockets
(`ws`). A React + Vite dashboard comes later.

## Setup

```bash
git clone https://github.com/Aabid-A/crowd-computer.git
cd crowd-computer
npm ci
git config core.hooksPath .githooks
scripts/check.sh
```

## Working here

Work follows [`AGENTS.md`](AGENTS.md). Terms are in [`GLOSSARY.md`](GLOSSARY.md),
decisions in [`docs/adr/`](docs/adr/).
