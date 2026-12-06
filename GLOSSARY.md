# Crowd Computer

A distributed renderer: a small replicated group of coordinators hands pieces of
a render job to a changing set of untrusted workers.

## Language

### Cluster

**Node**:
Any process taking part in the cluster, coordinator or worker.
_Avoid_: Server, peer, machine

**Coordinator**:
One of the three nodes that agree on the log and, when leading, manage the job.
_Avoid_: Master, manager

**Worker**:
A node that computes tiles. It may join or leave at any time and may return wrong results.
_Avoid_: Slave, client, agent

### Consensus

**Leader**:
The one coordinator that accepts new log entries and hands out tiles during a term.
_Avoid_: Primary

**Follower**:
A coordinator that replicates the leader's log and votes in elections.
_Avoid_: Replica, secondary

**Term**:
A numbered period with at most one leader; a new election starts a new term.
_Avoid_: Epoch, round

**Log entry**:
One recorded change in the replicated log, tagged with the term it was created in.
_Avoid_: Event, record

**Commit**:
The point at which a log entry is stored on a quorum under the leader's rules and can no longer be lost.
_Avoid_: Confirm, persist

**Quorum**:
A majority of coordinators: two of three.
_Avoid_: Majority group

**Pre-vote**:
The round a coordinator runs before an election, asking whether a quorum would vote for it; its term changes only if they would, so a coordinator cut off by a partition cannot force an election when it rejoins.
_Avoid_: Pre-election, trial vote

**Partition**:
A network split in which some nodes cannot reach others while all keep running.
_Avoid_: Netsplit, outage

### Work

**Job**:
A whole render request, made of one or more frames.
_Avoid_: Task, render

**Frame**:
One image of a job.
_Avoid_: Picture

**Tile**:
A rectangle of a frame, the unit of work given to a worker.
_Avoid_: Chunk, block, task

**Heartbeat**:
A periodic message showing the sender is still alive.
_Avoid_: Ping, keepalive

**Lease**:
A worker's time-limited claim on a tile; when it expires the tile can be given to another worker.
_Avoid_: Lock, reservation

**Liar**:
A worker caught returning a result that disagrees with the verified one; the leader gives it no more tiles.
_Avoid_: Cheater, bad worker

**Straggler**:
A worker or tile that is alive but far slower than expected.
_Avoid_: Laggard, slow node

**Zoom**:
A job of several frames closing in on one point of the Mandelbrot set, each frame submitted as its own `job` command and named `<zoom>-<n>`. The cluster renders one zoom at a time.
_Avoid_: Animation, sequence

**Values text**:
A tile's values as one string: base64 of unsigned 16-bit little-endian integers, row by row (docs/PROTOCOL.md). Iteration counts, or smooth counts in 64ths for a smooth job.
_Avoid_: Iterations array, pixels
