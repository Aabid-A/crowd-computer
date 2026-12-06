import { describe, expect, it } from "vitest";
import { parseCommand } from "../protocol/parse.js";
import { zoomSequence } from "./zoom.js";

describe("zoom sequence", () => {
  it("makes several smooth frames of at least 512x512, each closer in, that parse as jobs", () => {
    const jobs = zoomSequence("zoom-x");
    expect(jobs.length).toBeGreaterThanOrEqual(3);
    expect(jobs.map((job) => job.id)).toEqual(jobs.map((_, n) => `zoom-x-${n + 1}`));
    for (const [n, job] of jobs.entries()) {
      expect(job.width).toBeGreaterThanOrEqual(512);
      expect(job.smooth).toBe(true);
      expect(parseCommand({ type: "job", job })).toEqual({ ok: true, message: { type: "job", job } });
      if (n > 0) expect(job.pixelSize).toBeLessThan(jobs[n - 1]!.pixelSize);
    }
  });
});
