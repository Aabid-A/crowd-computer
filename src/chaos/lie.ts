// Wrong results on purpose, for lying workers in chaos runs and simulations.
import { computeTile } from "../jobs/mandelbrot.js";
import type { JobSpec } from "../protocol/messages.js";

/**
 * Computes a tile, then shifts every count by `offset`, wrapping within
 * 0..maxIterations. The result still fits the tile, so only verification can
 * catch it. Liars with different offsets disagree with each other too.
 */
export function lyingCompute(offset: number): (job: JobSpec, tile: number) => number[] {
  return (job, tile) => computeTile(job, tile).map((count) => (count + offset) % (job.maxIterations + 1));
}
