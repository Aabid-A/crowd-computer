// The Mandelbrot job: how a frame splits into tiles, how a worker computes a
// tile, and how tile results make the frame. Browser-safe: no Node APIs.
import type { JobSpec } from "../protocol/messages.js";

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

/** Whether `iterations` could be the result for `tile`: right length, counts in range. */
export function fitsTile(job: JobSpec, tile: number, iterations: readonly number[]): boolean {
  if (!Number.isInteger(tile) || tile < 0 || tile >= tileCount(job)) return false;
  const { width, height } = tileRect(job, tile);
  return iterations.length === width * height && iterations.every((n) => n >= 0 && n <= job.maxIterations);
}

/** Iteration counts for the tile's pixels, row by row. */
export function computeTile(job: JobSpec, tile: number): number[] {
  const { x, y, width, height } = tileRect(job, tile);
  const iterations: number[] = [];
  for (let row = y; row < y + height; row++) {
    const ci = job.centerY + (row - job.height / 2) * job.pixelSize;
    for (let column = x; column < x + width; column++) {
      const cr = job.centerX + (column - job.width / 2) * job.pixelSize;
      iterations.push(escapeTime(cr, ci, job.maxIterations));
    }
  }
  return iterations;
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

/** The frame's iteration counts, row by row, from one result per tile. */
export function assembleFrame(job: JobSpec, results: (tile: number) => readonly number[]): Uint16Array {
  const frame = new Uint16Array(job.width * job.height);
  for (let tile = 0; tile < tileCount(job); tile++) {
    const { x, y, width, height } = tileRect(job, tile);
    const iterations = results(tile);
    for (let row = 0; row < height; row++) {
      frame.set(iterations.slice(row * width, (row + 1) * width), (y + row) * job.width + x);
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
  return Uint8Array.from(frame, (n) => (n >= job.maxIterations ? 0 : Math.round(255 * Math.sqrt(n / job.maxIterations))));
}
