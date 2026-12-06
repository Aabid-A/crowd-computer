// A Mandelbrot zoom: several frames closing in on one point, each its own job.
import type { JobSpec } from "../protocol/messages.js";
import { tileCount } from "./mandelbrot.js";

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

/**
 * Which frame of which zoom a job is, from its id alone (`<name>-<frame>`, as
 * zoomSequence names them), or undefined for a job that is not a zoom frame.
 * Read from the id, not remembered, so a zoom replayed from the log after the
 * cluster restarts still counts its frames.
 */
export function zoomFrame(jobId: string): { name: string; frame: number; frames: number } | undefined {
  const match = /^(zoom-[0-9a-z]+)-(\d+)$/.exec(jobId);
  const frame = Number(match?.[2]);
  if (!match || !(frame >= 1 && frame <= ZOOM.frames)) return undefined;
  return { name: match[1]!, frame, frames: ZOOM.frames };
}

/**
 * The name of a zoom among `zooms` with a frame not yet fully committed, if
 * any, from how many tiles of each job have committed. A zoom adds about 3 MB
 * to the log, so the cluster runs one at a time.
 */
export function unfinishedZoom(zooms: readonly JobSpec[], committed: (job: string) => number): string | undefined {
  const job = zooms.find((zoom) => committed(zoom.id) < tileCount(zoom));
  return job?.id.replace(/-\d+$/, "");
}
