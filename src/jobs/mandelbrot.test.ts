import { describe, expect, it } from "vitest";
import type { JobSpec } from "../protocol/messages.js";
import { colourValues, computeValues, valueLimit } from "./mandelbrot.js";

const job: JobSpec = { id: "s", width: 64, height: 1, tileSize: 64, centerX: -0.75, centerY: 0.1, pixelSize: 0.0005, maxIterations: 500, smooth: true };

describe("smooth colouring", () => {
  it("gives continuous counts in 64ths, with points in the set at the limit", () => {
    const smooth = computeValues(job, 0);
    const plain = computeValues({ ...job, smooth: undefined } as unknown as JobSpec, 0);
    // Whole iteration counts step in jumps of 64ths; smooth ones move by fractions.
    const steps = (values: Uint16Array) => new Set(values.slice(1).map((v, i) => Math.abs(v - values[i]!)));
    expect([...steps(smooth)].some((step) => step % 64 !== 0)).toBe(true);
    expect(Math.max(...smooth)).toBeLessThanOrEqual(valueLimit(job));
    const inside = computeValues({ ...job, centerX: 0, centerY: 0, width: 1 }, 0);
    expect(inside[0]).toBe(valueLimit(job));
    expect(plain.every((n) => n <= job.maxIterations)).toBe(true);
  });

  it("colours neighbouring counts alike and the set black", () => {
    const pixels = colourValues(job, [6400, 6401, valueLimit(job)]);
    for (let channel = 0; channel < 3; channel++) expect(Math.abs(pixels[channel]! - pixels[4 + channel]!)).toBeLessThanOrEqual(2);
    expect([...pixels.slice(8, 12)]).toEqual([0, 0, 0, 255]);
    // Counts far apart get visibly different colours.
    const far = colourValues(job, [64 * 2, 64 * 20]);
    expect(Math.abs(far[0]! - far[4]!) + Math.abs(far[1]! - far[5]!) + Math.abs(far[2]! - far[6]!)).toBeGreaterThan(60);
  });
});
