# Protocol

Every message that crosses the network is described here before it appears in
`src/protocol/`.

## Raft messages

Coordinators exchange six messages. Each is one JSON object. The names and
rules follow Raft (Ongaro and Ousterhout, figure 2).

Every message has these fields:

| Field | Value |
|---|---|
| `type` | the message name, as in the headings below |
| `term` | the sender's term, an integer of 1 or more, except where a message below says otherwise |
| `from` | the sending coordinator's id, a non-empty string |

An index is a position in the log. The first log entry has index 1, and index 0
means "before the first entry". Every integer is zero or more and at most
2^53 - 1. A log position is an index and the term of the log entry there. The
two are both 0 or both above 0.

### `vote-request`

A coordinator standing for election asks for a vote in `term`.

| Field | Value |
|---|---|
| `lastLogIndex` | index of the sender's last log entry, 0 if its log is empty |
| `lastLogTerm` | term of that log entry, 0 if its log is empty. Lower than `term` |

### `vote-reply`

| Field | Value |
|---|---|
| `voteGranted` | boolean |

### `pre-vote-request`

Before standing for election, a coordinator asks whether it could win
(pre-vote, Raft thesis §9.6). It sends this when its election timeout passes,
without changing its own term or vote and without saving anything. Only once a
quorum, itself included, grants it a pre-vote does it raise its term and send
`vote-request`. A coordinator cut off by a partition never gets that quorum, so
its term stays where it was and rejoining does not force an election.

`term` here is the term the sender would stand in: its own term plus one. The
receiver does not take it as the sender's term, so it never steps down for it.

| Field | Value |
|---|---|
| `round` | which of the sender's pre-votes this is, an integer of 0 or more. The sender never reuses one |
| `lastLogIndex` | as in `vote-request` |
| `lastLogTerm` | as in `vote-request`. Lower than `term` |

Each coordinator counts its pre-votes in `round`. The count is not saved: it
starts at the coordinator's start time in milliseconds and adds 1 for each
pre-vote. Pre-votes are at least one election timeout apart, so a round never
passes the time it was sent, and a restarted coordinator starts above every
round it used before. A reply sent to a crashed process also goes nowhere in
the real cluster, since its connection is closed; in the simulation, where the
same id keeps receiving across a restart, the higher start is what keeps an old
reply from matching.

The receiver grants the pre-vote only if all of these hold:

- `term` is above the receiver's own term;
- the sender's log is at least as up to date as the receiver's, by the same
  rule as a vote;
- the receiver is not the leader, and has not heard from a leader of its
  current term within the shortest election timeout.

Granting changes neither the receiver's term nor its vote, and resets no timer.

### `pre-vote-reply`

| Field | Value |
|---|---|
| `proposedTerm` | the `term` of the `pre-vote-request` this answers, 1 or more. Above `term` when `voteGranted` is true |
| `round` | the `round` of the `pre-vote-request` this answers |
| `voteGranted` | boolean |

`term` is the replier's own term, which may be 0 here: a coordinator that has
never seen a term can still answer. A reply with a term above the requester's
makes the requester step down to that term, as with any message. The
requester counts a granted pre-vote only while its pre-vote is open (from the
election timeout that started it until it stands for election, hears from a
leader, or moves to another term) and only if `proposedTerm` and `round` are
those of that pre-vote. So a grant counts only towards the pre-vote it
answers: a late grant from any earlier pre-vote, in this term or an earlier
one, is ignored. A grant from a replier whose own term is behind still counts.

### `append-entries-request`

The leader of `term` sends log entries to a follower. An empty `entries` list is
the leader's heartbeat.

| Field | Value |
|---|---|
| `prevLogIndex` | index of the log entry just before `entries` |
| `prevLogTerm` | term of that log entry, 0 if `prevLogIndex` is 0. At most `term` |
| `entries` | list of log entries, in log order. The first has index `prevLogIndex + 1` |
| `leaderCommit` | the leader's commit index |

A log entry is an object with two fields:

| Field | Value |
|---|---|
| `term` | term the log entry was created in, 1 or more |
| `command` | any JSON value. The commands coordinators act on are under "Log entry commands" |

Log entry terms never decrease along the list. The first is at least
`prevLogTerm`, and none is above the message's `term`.

### `append-entries-reply`

| Field | Value |
|---|---|
| `success` | boolean. False if the sender rejected the request |
| `matchIndex` | present only when `success` is true: the index of the last log entry the request covered, `prevLogIndex` plus the number of entries |

Replies can arrive late or out of order, so `matchIndex` tells the leader which
request succeeded.

## Log entry commands

Raft carries any JSON value as a command. Coordinators apply the commands
below once they commit, in log order, and skip any other value. Leases,
assignments and which workers are alive are not in the log: they live on the
leader only, so a new leader rebuilds the job from committed log entries and
leases its unfinished tiles again.

### `job`

A job to render. Its id is unique: a second `job` command with the same id is
skipped, so submitting a job again is safe.

| Field | Value |
|---|---|
| `job` | a job description, below |

A job description has these fields. Coordinates are those of the complex plane.

| Field | Value |
|---|---|
| `id` | non-empty string of at most 64 characters |
| `width`, `height` | the frame's size in pixels, 1 to 4096 |
| `tileSize` | the side of a square tile in pixels, 1 to 64. Tiles at the right and bottom edges may be smaller |
| `centerX`, `centerY` | the point at the centre of the frame, finite numbers |
| `pixelSize` | the width of one pixel, a finite number above 0 |
| `maxIterations` | 1 to 1000 |
| `smooth` | optional, `true` only: results carry smooth (fractional) iteration counts, below |

Tiles are numbered from 0 in rows, left to right and top to bottom.

### `tile-result`

A tile's verified iteration counts. A result for a tile that already has one,
or for an unknown job, is skipped.

| Field | Value |
|---|---|
| `job` | the job's id |
| `tile` | the tile's number |
| `workers` | the ids, as the leader knew them, of the workers whose results agreed: 2 to 16 distinct ids |
| `rejected` | the ids of workers whose results for this tile disagreed with `iterations`: up to 16 distinct ids, none in `workers` |
| `iterations` | the tile's values, row by row, as values text (below) |

#### Values text

A tile's values travel and are kept as one string, to keep results and the log
small: the standard base64 (with `=` padding) of the values as unsigned 16-bit
little-endian integers, row by row. A tile of 64x64 is 8 KiB of values and
about 11 KiB of text.

Without `smooth`, each value is an iteration count, 0 to `maxIterations`. With
`smooth`, each value is a fixed-point smooth iteration count, 64 times the
continuous count `n + 1 - log2(log2 |z_n|)` rounded to the nearest integer and
clamped to 0 to `64 * maxIterations`; a point that never escapes is exactly
`64 * maxIterations`. Colour is applied by whoever draws the values, never
stored.

#### Verification

Workers may return wrong results, so the leader proposes a `tile-result` only
once two results from distinct workers are byte-equal. Until then it leases the
tile to more workers, picking which tiles a worker double-checks at random. A
worker whose result disagrees with the agreed one is named in `rejected`, and
the leader that caught it gives it no more tiles. Results waiting for a match
and caught workers live on the leader only, because each coordinator names
its worker connections itself; a new leader starts the tile's check again and
catches liars afresh.

This assumes most workers are honest. Liars that agree with each other, by
returning the same wrong result, can get a wrong tile committed: verification
catches independent liars, not colluding ones.

A leased tile whose worker takes more than three times the median tile time is
a straggler: the leader leases it to another worker as well, and the first
verified result wins. Results that arrive after the tile is verified are
ignored.

## Worker messages

Workers are untrusted. They do not hold the cluster token: a worker connects
to a coordinator's worker address, which is separate from the address
coordinators use, so nothing a worker sends reaches Raft. Each frame is one
JSON object with a `type` field. The coordinator names each worker connection
itself; a worker never says who it is.

### Worker to coordinator

#### `heartbeat`

Sent every heartbeat interval (500 ms by default). It has no other fields. The
leader counts a worker as alive until it misses its heartbeats for the worker
timeout (2 s by default), then releases the worker's lease. A worker with no
lease that sends a heartbeat to the leader is given a tile if one is free.

#### `result`

| Field | Value |
|---|---|
| `job` | the job's id, from `assign` |
| `tile` | the tile's number, from `assign` |
| `iterations` | values text, as for `tile-result`: up to 4096 values from 0 to 64000 |

### Coordinator to worker

#### `assign`

The leader leases a tile to the worker. The lease lasts 3 s by default; if no
result arrives in time the tile may go to another worker.

| Field | Value |
|---|---|
| `job` | the job description, as in the `job` command |
| `tile` | the tile's number |

#### `leader`

The reply to every `heartbeat`. A follower uses it to send the worker to the
leader.

| Field | Value |
|---|---|
| `leader` | the leader's id, or `null` while there is none |

A worker that hears nothing from its coordinator for four heartbeat intervals,
or hears `null`, tries another coordinator. A leader that has not heard from a
quorum within the longest election timeout answers `null` and leases nothing,
so workers leave a leader cut off by a partition.

## Validation

`parseMessage` in `src/protocol/` checks a decoded JSON value against this
document. It rejects a value with a missing field, a field of the wrong type, a
field not listed here, an unknown `type`, or a broken rule above. It checks one
message on its own. Whether a term is stale or a log matches is for Raft to
decide.

`parseWorkerMessage` and `parseCoordinatorReply` check worker messages the same
way, and `parseCommand` checks a committed command. Values text must be valid
base64 of at most 4096 values. Whether a result has the right number of values
for its tile, each in range for its job, and whether a job and tile exist, is
for the scheduler to decide.
