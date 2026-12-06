import { describe, expect, it } from "vitest";
import { parseCommand } from "../protocol/parse.js";
import { tileCount } from "./mandelbrot.js";
import { unfinishedZoom, zoomFrame, zoomSequence } from "./zoom.js";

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

  it("names the zoom still rendering, so only one runs at a time", () => {
    const jobs = zoomSequence("zoom-x");
    const total = tileCount(jobs[0]!);
    expect(unfinishedZoom([], () => 0)).toBeUndefined();
    expect(unfinishedZoom(jobs, () => 0)).toBe("zoom-x");
    expect(unfinishedZoom(jobs, (id) => (id === "zoom-x-4" ? total - 1 : total))).toBe("zoom-x");
    expect(unfinishedZoom(jobs, () => total)).toBeUndefined();
  });

  it("knows a zoom frame's place from its job id alone, so a zoom replayed from the log after a restart keeps its counter", () => {
    const jobs = zoomSequence("zoom-mxbz84wr");
    expect(jobs.map((job) => zoomFrame(job.id))).toEqual(jobs.map((_, n) => ({ name: "zoom-mxbz84wr", frame: n + 1, frames: jobs.length })));
    expect(zoomFrame("mandelbrot-2")).toBeUndefined();
    expect(zoomFrame("zoom-x")).toBeUndefined();
  });
});
