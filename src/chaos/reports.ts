// Each node's latest report, for `chaos status` and the dashboard. A report
// belongs to the process that sent it, so when that process exits its report
// goes too, whatever else has already reacted to the exit. A report left
// behind would show a dead coordinator as still running.

export class NodeReports<P, R> {
  readonly #reports = new Map<string, { from: P; report: R }>();

  /** Records the latest report from this process of the node. */
  set(name: string, from: P, report: R): void {
    this.#reports.set(name, { from, report });
  }

  /** Forgets the node's report if this process sent it; a newer process's report stays. */
  exited(name: string, process: P): void {
    if (this.#reports.get(name)?.from === process) this.#reports.delete(name);
  }

  get(name: string): R | undefined {
    return this.#reports.get(name)?.report;
  }

  entries(): [string, R][] {
    return [...this.#reports].map(([name, { report }]) => [name, report]);
  }
}
