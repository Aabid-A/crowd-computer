// Test helper: checks the Raft safety properties (figure 3 of the Raft paper)
// over the coordinators of a simulated cluster, after every step.
import type { LogEntry } from "../protocol/messages.js";
import type { NodeId } from "../transport/transport.js";
import type { Raft } from "./raft.js";

/** What the checker reads from a coordinator. */
export type CoordinatorView = Pick<Raft, "id" | "currentTerm" | "role" | "log" | "commitIndex">;

const same = (x: LogEntry | undefined, y: LogEntry | undefined) => JSON.stringify(x) === JSON.stringify(y);

export class SafetyChecker {
  /** Every violation seen so far, oldest first. */
  readonly violations: string[] = [];
  readonly #leadersByTerm = new Map<number, NodeId>();
  /** The longest committed prefix seen, with the term each log entry was first seen committed in. */
  readonly #committed: { entry: LogEntry; term: number }[] = [];
  /** Last commitIndex per coordinator object, so a restart starts again from 0. */
  readonly #lastCommit = new WeakMap<CoordinatorView, number>();

  /**
   * Checks the coordinators as they are now, against each other and against
   * what came before. Stops checking after the first step with a violation.
   */
  check(at: number, coordinators: readonly CoordinatorView[]): void {
    if (this.violations.length > 0) return;
    const report = (violation: string) => this.violations.push(`at ${at}ms: ${violation}`);
    for (const raft of coordinators) {
      this.#checkElection(raft, report);
      this.#checkCommit(raft, report);
    }
    for (const raft of coordinators) this.#checkLeaderCompleteness(raft, report);
    coordinators.forEach((x, i) => coordinators.slice(i + 1).forEach((y) => checkLogMatching(x, y, report)));
  }

  #checkElection(raft: CoordinatorView, report: (violation: string) => void): void {
    if (raft.role !== "leader") return;
    const leader = this.#leadersByTerm.get(raft.currentTerm);
    if (leader === undefined) this.#leadersByTerm.set(raft.currentTerm, raft.id);
    else if (leader !== raft.id) report(`election safety: ${leader} and ${raft.id} both lead term ${raft.currentTerm}`);
  }

  #checkCommit(raft: CoordinatorView, report: (violation: string) => void): void {
    const last = this.#lastCommit.get(raft) ?? 0;
    if (raft.commitIndex < last) report(`${raft.id} commitIndex moved back from ${last} to ${raft.commitIndex}`);
    this.#lastCommit.set(raft, raft.commitIndex);
    for (let i = 0; i < raft.commitIndex; i++) {
      const entry = raft.log[i]!;
      const committed = this.#committed[i];
      if (!committed) this.#committed.push({ entry, term: raft.currentTerm });
      else if (!same(committed.entry, entry)) {
        report(`committed prefixes: ${raft.id} commits ${JSON.stringify(entry)} at index ${i + 1}, ` +
          `earlier committed ${JSON.stringify(committed.entry)}`);
      }
    }
  }

  #checkLeaderCompleteness(raft: CoordinatorView, report: (violation: string) => void): void {
    if (raft.role !== "leader") return;
    this.#committed.forEach(({ entry, term }, i) => {
      if (raft.currentTerm > term && !same(raft.log[i], entry)) {
        report(`leader completeness: ${raft.id}, leader of term ${raft.currentTerm}, lacks ` +
          `${JSON.stringify(entry)} at index ${i + 1}, committed in term ${term}`);
      }
    });
  }
}

/** If two logs hold a log entry with the same index and term, they agree up to it. */
function checkLogMatching(x: CoordinatorView, y: CoordinatorView, report: (violation: string) => void): void {
  let index = Math.min(x.log.length, y.log.length);
  while (index > 0 && x.log[index - 1]!.term !== y.log[index - 1]!.term) index--;
  for (let i = 0; i < index; i++) {
    if (!same(x.log[i], y.log[i])) {
      report(`log matching: ${x.id} and ${y.id} agree on the term at index ${index} but differ at index ${i + 1}`);
      return;
    }
  }
}
