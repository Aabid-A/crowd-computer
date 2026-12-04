# Protocol

Every message that crosses the network is described here before it appears in
`src/protocol/`.

## Raft messages

Coordinators exchange four messages. Each is one JSON object. The names and
rules follow Raft (Ongaro and Ousterhout, figure 2).

Every message has these fields:

| Field | Value |
|---|---|
| `type` | the message name, as in the headings below |
| `term` | the sender's term, an integer of 1 or more |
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
| `command` | any JSON value. Its contents are not defined yet |

Log entry terms never decrease along the list. The first is at least
`prevLogTerm`, and none is above the message's `term`.

### `append-entries-reply`

| Field | Value |
|---|---|
| `success` | boolean. False if the sender rejected the request |
| `matchIndex` | present only when `success` is true: the index of the last log entry the request covered, `prevLogIndex` plus the number of entries |

Replies can arrive late or out of order, so `matchIndex` tells the leader which
request succeeded.

## Validation

`parseMessage` in `src/protocol/` checks a decoded JSON value against this
document. It rejects a value with a missing field, a field of the wrong type, a
field not listed here, an unknown `type`, or a broken rule above. It checks one
message on its own. Whether a term is stale or a log matches is for Raft to
decide.
