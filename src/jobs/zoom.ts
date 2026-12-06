// A Mandelbrot zoom: several frames closing in on one point, each its own job.
import type { JobSpec } from "../protocol/messages.js";

export const ZOOM = {
  /** In the seahorse valley, where every frame has detail. */
  centerX: -0.743643887037151,
  centerY: 0.13182590420533,
  size: 512,
  tileSize: 64,
  frames: 4,
  /** The first frame's width in the complex plane; each next one is ZOOM.factor of it. */
  startWidth: 0.5,
  factor: 0.25,
} as const;

/** The jobs of one zoom, `<name>-1` to `<name>-<frames>`: smooth, so they can be coloured without bands. */
export function zoomSequence(name: string, frames: number = ZOOM.frames): JobSpec[] {
  return Array.from({ length: frames }, (_, n): JobSpec => ({
    id: `${name}-${n + 1}`,
    width: ZOOM.size,
    height: ZOOM.size,
    tileSize: ZOOM.tileSize,
    centerX: ZOOM.centerX,
    centerY: ZOOM.centerY,
    pixelSize: (ZOOM.startWidth * ZOOM.factor ** n) / ZOOM.size,
    // Deeper frames need more iterations to show the edge of the set.
    maxIterations: Math.min(1000, 300 + 150 * n),
    smooth: true,
  }));
}
