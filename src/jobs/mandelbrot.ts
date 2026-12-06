// The Mandelbrot job: how a frame splits into tiles, how a worker computes a
// tile, and how tile results make the frame. Browser-safe: no Node APIs.
import type { JobSpec } from "../protocol/messages.js";
import { decodeValues, encodeValues, SMOOTH_SCALE } from "../protocol/values.js";

export interface TileRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function tileCount(job: JobSpec): number {
  return Math.ceil(job.width / job.tileSize) * Math.ceil(job.height / job.tileSize);
}

/** Tile `tile` of the frame; tiles are numbered in rows from the top left. */
export function tileRect(job: JobSpec, tile: number): TileRect {
  const columns = Math.ceil(job.width / job.tileSize);
  const x = (tile % columns) * job.tileSize;
  const y = Math.floor(tile / columns) * job.tileSize;
  return { x, y, width: Math.min(job.tileSize, job.width - x), height: Math.min(job.tileSize, job.height - y) };
}

/** The largest value a result for `job` holds: points that never escape. */
export function valueLimit(job: JobSpec): number {
  return job.smooth ? job.maxIterations * SMOOTH_SCALE : job.maxIterations;
}

/** Whether `iterations` (values text) could be the result for `tile`: right length, values in range. */
export function fitsTile(job: JobSpec, tile: number, iterations: string): boolean {
  if (!Number.isInteger(tile) || tile < 0 || tile >= tileCount(job)) return false;
  const { width, height } = tileRect(job, tile);
  const values = decodeValues(iterations);
  const limit = valueLimit(job);
  return values.length === width * height && values.every((n) => n <= limit);
}

/** The tile's values, row by row: iteration counts, or smooth counts in 64ths for a smooth job. */
export function computeValues(job: JobSpec, tile: number): Uint16Array {
  const { x, y, width, height } = tileRect(job, tile);
  const values = new Uint16Array(width * height);
  const escape = job.smooth ? smoothEscape : escapeTime;
  let i = 0;
  for (let row = y; row < y + height; row++) {
    const ci = job.centerY + (row - job.height / 2) * job.pixelSize;
    for (let column = x; column < x + width; column++) {
      const cr = job.centerX + (column - job.width / 2) * job.pixelSize;
      values[i++] = escape(cr, ci, job.maxIterations);
    }
  }
  return values;
}

/** The tile's result as values text, as a worker sends it. */
export function computeTile(job: JobSpec, tile: number): string {
  return encodeValues(computeValues(job, tile));
}

function escapeTime(cr: number, ci: number, maxIterations: number): number {
  let zr = 0;
  let zi = 0;
  let n = 0;
  while (n < maxIterations && zr * zr + zi * zi <= 4) {
    const next = zr * zr - zi * zi + cr;
    zi = 2 * zr * zi + ci;
    zr = next;
    n++;
  }
  return n;
}

/** Escape radius for smooth counts: large, so the continuous count has no bands. */
const SMOOTH_RADIUS_SQUARED = 256 * 256;

/**
 * The continuous count n + 1 - log2(log2 |z|), in 64ths, clamped below the
 * limit; a point that never escapes is exactly the limit.
 */
function smoothEscape(cr: number, ci: number, maxIterations: number): number {
  let zr = 0;
  let zi = 0;
  let n = 0;
  while (n < maxIterations && zr * zr + zi * zi <= SMOOTH_RADIUS_SQUARED) {
    const next = zr * zr - zi * zi + cr;
    zi = 2 * zr * zi + ci;
    zr = next;
    n++;
  }
  const limit = maxIterations * SMOOTH_SCALE;
  if (n >= maxIterations) return limit;
  const smooth = n + 1 - Math.log2(Math.log2(zr * zr + zi * zi) / 2);
  return Math.min(limit - 1, Math.max(0, Math.round(smooth * SMOOTH_SCALE)));
}

/** The frame's values, row by row, from one result (values text) per tile. */
export function assembleFrame(job: JobSpec, results: (tile: number) => string): Uint16Array {
  const frame = new Uint16Array(job.width * job.height);
  for (let tile = 0; tile < tileCount(job); tile++) {
    const { x, y, width, height } = tileRect(job, tile);
    const values = decodeValues(results(tile));
    for (let row = 0; row < height; row++) {
      frame.set(values.subarray(row * width, (row + 1) * width), (y + row) * job.width + x);
    }
  }
  return frame;
}

/** The whole frame in one process, as a reference for the distributed render. */
export function renderFrame(job: JobSpec): Uint16Array {
  return assembleFrame(job, (tile) => computeTile(job, tile));
}

/** Grey levels for an image: points in the set are black, fast escapes are dark. */
export function shade(job: JobSpec, frame: Uint16Array): Uint8Array {
  const limit = valueLimit(job);
  return Uint8Array.from(frame, (n) => (n >= limit ? 0 : Math.round(255 * Math.sqrt(n / limit))));
}

/**
 * RGB for one value: a smooth cosine palette over the continuous count, so
 * neighbouring counts get neighbouring colours with no bands. Black inside the set.
 */
export function colour(job: JobSpec, value: number, out: Uint8ClampedArray, at: number): void {
  const limit = valueLimit(job);
  if (value >= limit) {
    out[at] = out[at + 1] = out[at + 2] = 0;
    return;
  }
  const count = job.smooth ? value / SMOOTH_SCALE : value;
  // Logarithmic, so deep zooms with many iterations still cycle through the palette.
  const t = Math.log2(1 + count) * 0.3;
  out[at] = 255 * (0.5 + 0.5 * Math.cos(2 * Math.PI * (t + 0.0)));
  out[at + 1] = 255 * (0.5 + 0.5 * Math.cos(2 * Math.PI * (t + 0.15)));
  out[at + 2] = 255 * (0.5 + 0.5 * Math.cos(2 * Math.PI * (t + 0.3)));
}

/** RGBA pixels for values, coloured with `colour`. */
export function colourValues(job: JobSpec, values: ArrayLike<number>): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    colour(job, values[i]!, pixels, i * 4);
    pixels[i * 4 + 3] = 255;
  }
  return pixels;
}
