// Wrong results on purpose, for lying workers in chaos runs and simulations.
import { computeValues, valueLimit } from "../jobs/mandelbrot.js";
import type { JobSpec } from "../protocol/messages.js";
import { encodeValues } from "../protocol/values.js";

/**
 * Computes a tile, then shifts every value by `offset`, wrapping within
 * the job's range. The result still fits the tile, so only verification can
 * catch it. Liars with different offsets disagree with each other too.
 */
export function lyingCompute(offset: number): (job: JobSpec, tile: number) => string {
  return (job, tile) => encodeValues(computeValues(job, tile).map((value) => (value + offset) % (valueLimit(job) + 1)));
}
