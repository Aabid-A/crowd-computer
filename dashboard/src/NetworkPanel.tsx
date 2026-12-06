// The network view: coordinators and workers as nodes on a canvas, with a dot
// travelling along the link for each message (or bundle of heavy-traffic
// messages). Each message kind has its own colour and shape, named in the
// legend; election messages are also labelled in flight in slow motion.
import { useEffect, useRef } from "react";
import { MESSAGE_KINDS, type MessageKind } from "../../src/chaos/message-feed.js";
import { layout, type Flights, type Point } from "./network.js";
import type { Screen } from "./view.js";

const LABELS: Record<MessageKind, string> = {
  heartbeat: "Heartbeat",
  "vote-request": "Vote request",
  vote: "Vote",
  append: "Append",
  lease: "Tile lease",
  result: "Tile result",
};
/** Election dots carry their name in flight at this speed and slower. */
const LABEL_AT_SPEED = 0.5;
const HEIGHT = { narrow: 260, wide: 420 };
const WORKER_TINTS = 8;

type Shape = "dot" | "diamond" | "triangle" | "square" | "ring" | "box";
const SHAPES: Record<MessageKind, Shape> = {
  heartbeat: "dot",
  "vote-request": "diamond",
  vote: "triangle",
  append: "square",
  lease: "ring",
  result: "box",
};

function trace(c: CanvasRenderingContext2D, shape: Shape, x: number, y: number, r: number): void {
  c.beginPath();
  switch (shape) {
    case "dot":
    case "ring":
      c.arc(x, y, shape === "dot" ? r * 0.7 : r, 0, Math.PI * 2);
      break;
    case "diamond":
      c.moveTo(x, y - r * 1.2);
      c.lineTo(x + r, y);
      c.lineTo(x, y + r * 1.2);
      c.lineTo(x - r, y);
      c.closePath();
      break;
    case "triangle":
      c.moveTo(x, y - r * 1.1);
      c.lineTo(x + r, y + r * 0.8);
      c.lineTo(x - r, y + r * 0.8);
      c.closePath();
      break;
    case "square":
    case "box":
      c.rect(x - r * 0.85, y - r * 0.85, r * 1.7, r * 1.7);
      break;
  }
}

/** Fills solid shapes; rings and boxes are outlines, so shape tells kinds apart without colour. */
function drawShape(c: CanvasRenderingContext2D, shape: Shape, x: number, y: number, r: number, colour: string): void {
  trace(c, shape, x, y, r);
  if (shape === "ring" || shape === "box") {
    c.lineWidth = 2;
    c.strokeStyle = colour;
    c.stroke();
  } else {
    c.fillStyle = colour;
    c.fill();
  }
}

function LegendShape({ kind }: { kind: MessageKind }) {
  const shape = SHAPES[kind];
  const colour = `var(--msg-${kind})`;
  const outline = shape === "ring" || shape === "box";
  const paint = outline ? { fill: "none", stroke: colour, strokeWidth: 2 } : { fill: colour };
  return (
    <svg width="12" height="12" viewBox="-6 -6 12 12" aria-hidden>
      {shape === "dot" && <circle r="3" {...paint} />}
      {shape === "ring" && <circle r="4" {...paint} />}
      {shape === "diamond" && <path d="M0 -5.5 4.5 0 0 5.5 -4.5 0z" {...paint} />}
      {shape === "triangle" && <path d="M0 -5 4.5 3.5 -4.5 3.5z" {...paint} />}
      {(shape === "square" || shape === "box") && <rect x="-4" y="-4" width="8" height="8" {...paint} />}
    </svg>
  );
}

function pill(c: CanvasRenderingContext2D, text: string, x: number, y: number, fill: string, ink: string): void {
  c.font = "500 10px ui-monospace, Menlo, monospace";
  const width = c.measureText(text).width + 12;
  c.fillStyle = fill;
  c.beginPath();
  c.roundRect(x - width / 2, y - 8, width, 16, 8);
  c.fill();
  c.fillStyle = ink;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText(text, x, y + 0.5);
}

export function NetworkPanel({ view, flights }: { view: Screen; flights: Flights }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // The latest view, read by the animation loop without restarting it.
  const latest = useRef(view);
  latest.current = view;

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    const css = getComputedStyle(document.documentElement);
    const token = (name: string) => css.getPropertyValue(name).trim();
    const ink = token("--ink");
    const muted = token("--muted");
    const line = token("--line-strong");
    const live = token("--live");
    const fault = token("--fault");
    const panel = token("--panel");
    const colours = Object.fromEntries(MESSAGE_KINDS.map((kind) => [kind, token(`--msg-${kind}`)])) as Record<MessageKind, string>;
    const tints = Array.from({ length: WORKER_TINTS }, (_, n) => token(`--worker-${n}`));
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    let size = { width: 0, height: 0 };
    const resize = () => {
      const width = element.clientWidth;
      const height = width < 560 ? HEIGHT.narrow : HEIGHT.wide;
      const ratio = window.devicePixelRatio || 1;
      element.height = height * ratio;
      element.width = width * ratio;
      element.style.height = `${height}px`;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      size = { width, height };
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();

    let frame = 0;
    const draw = () => {
      frame = requestAnimationFrame(draw);
      const { coordinators, workers, speed } = latest.current;
      const places = layout(coordinators.map((c) => c.id), workers.map((w) => w.id), size.width, size.height);
      const at = (id: string): Point | undefined => places.get(id);
      context.clearRect(0, 0, size.width, size.height);
      context.lineWidth = 1;
      context.strokeStyle = line;
      context.setLineDash([]);
      // Links: every pair of coordinators, and each worker to the coordinator it talks to.
      for (let i = 0; i < coordinators.length; i++) {
        for (let j = i + 1; j < coordinators.length; j++) {
          const a = at(coordinators[i]!.id)!;
          const b = at(coordinators[j]!.id)!;
          context.beginPath();
          context.moveTo(a.x, a.y);
          context.lineTo(b.x, b.y);
          context.stroke();
        }
      }
      for (const worker of workers) {
        const a = at(worker.id);
        const b = worker.target && !worker.down ? at(worker.target) : undefined;
        if (!a || !b) continue;
        context.beginPath();
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        context.stroke();
      }

      // Dots: still at the midpoint when motion is reduced, so messages still show.
      const now = performance.now();
      for (const dot of flights.at(now)) {
        const from = at(dot.from);
        const to = at(dot.to);
        if (!from || !to) continue;
        const t = still.matches ? 0.5 : dot.progress;
        const x = from.x + (to.x - from.x) * t;
        const y = from.y + (to.y - from.y) * t;
        drawShape(context, SHAPES[dot.kind], x, y, 5, colours[dot.kind]);
        const election = dot.kind === "vote-request" || dot.kind === "vote";
        const note = election && speed <= LABEL_AT_SPEED ? LABELS[dot.kind] : dot.count > 1 ? `x${dot.count}` : "";
        if (note) {
          context.font = "500 10px ui-monospace, Menlo, monospace";
          context.textAlign = "left";
          context.textBaseline = "middle";
          context.fillStyle = election ? colours[dot.kind] : muted;
          // Election labels sit above or below their dot by direction, so a vote and its request don't overlap.
          context.fillText(note, x + 9, election && dot.from > dot.to ? y + 12 : y - 9);
        }
      }

      // Nodes on top of their links and dots.
      context.font = "500 13px ui-monospace, Menlo, monospace";
      for (const node of coordinators) {
        const p = at(node.id)!;
        const down = node.state === "down";
        const leader = node.state === "leader" && !node.staleLeader;
        context.beginPath();
        context.arc(p.x, p.y, 20, 0, Math.PI * 2);
        context.fillStyle = panel;
        context.fill();
        context.lineWidth = leader ? 2 : 1;
        context.strokeStyle = down ? fault : leader ? live : muted;
        context.setLineDash(down || node.state === "starting" ? [4, 3] : []);
        context.stroke();
        context.setLineDash([]);
        context.fillStyle = down ? muted : ink;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.font = "500 13px ui-monospace, Menlo, monospace";
        context.fillText(node.id, p.x, p.y);
        if (down) pill(context, "DOWN", p.x, p.y + 32, fault, ink);
        else if (leader) pill(context, "LEADER", p.x, p.y + 32, live, panel);
        else if (node.state === "candidate") pill(context, "CANDIDATE", p.x, p.y + 32, ink, panel);
      }
      workers.forEach((node, n) => {
        const p = at(node.id)!;
        context.fillStyle = panel;
        context.beginPath();
        context.roundRect(p.x - 26, p.y - 14, 52, 28, 4);
        context.fill();
        context.lineWidth = 2;
        context.strokeStyle = node.down ? fault : tints[n % WORKER_TINTS]!;
        context.setLineDash(node.down ? [4, 3] : []);
        context.stroke();
        context.setLineDash([]);
        context.fillStyle = node.down ? muted : ink;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.font = "500 12px ui-monospace, Menlo, monospace";
        context.fillText(node.id.replace(/^worker-/, "w"), p.x, p.y);
        if (node.down) pill(context, "DOWN", p.x, p.y - 24, fault, ink);
        else if (node.caught) pill(context, "LIAR", p.x, p.y - 24, fault, ink);
      });
    };
    draw();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [flights]);

  const summary = `${view.coordinators.length} coordinators, ${view.workers.length} workers${view.leader ? `, ${view.leader} leads` : ", no leader"}`;
  return (
    <>
      <div className="row between">
        <h2 className="label">Network</h2>
        <span className="mono muted note">dots run at {view.speed}x</span>
      </div>
      <canvas ref={canvas} className="network-canvas" role="img" aria-label={`Network: ${summary}. Messages move between nodes as dots.`} />
      <ul className="legend mono" aria-label="Message kinds">
        {MESSAGE_KINDS.map((kind) => (
          <li key={kind}>
            <LegendShape kind={kind} /> {LABELS[kind]}
          </li>
        ))}
      </ul>
    </>
  );
}
