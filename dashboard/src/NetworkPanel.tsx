// The network view: coordinators and workers as nodes on a canvas, with a dot
// travelling along the link for each message (or bundle of heavy-traffic
// messages). Each message kind has its own colour and shape, named in the
// legend; election messages are also labelled in flight in slow motion.
// Each node is also a button: clicking it, or Enter on it, opens a menu of its
// actions beside it, the same ones its card has.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { ClusterStatus } from "../../src/chaos/dashboard-messages.js";
import { ELECTION_KINDS, MESSAGE_KINDS, type MessageKind } from "../../src/chaos/message-feed.js";
import { ActionButtons, type Send } from "./ActionButtons.js";
import { coordinatorActions, workerActions } from "./actions.js";
import { layout, menuPlace, NODE_HIT, type Flights, type Point } from "./network.js";
import type { Screen } from "./view.js";

const LABELS: Record<MessageKind, string> = {
  heartbeat: "Heartbeat",
  "pre-vote-request": "Pre-vote request",
  "pre-vote": "Pre-vote",
  "vote-request": "Vote request",
  vote: "Vote",
  append: "Append",
  lease: "Tile lease",
  result: "Tile result",
};
/** Election dots carry their name in flight at this speed and slower. */
const LABEL_AT_SPEED = 0.5;
const WORKER_TINTS = 8;

type Shape = "dot" | "diamond" | "triangle" | "square" | "ring" | "box" | "open-diamond" | "open-triangle";
/** Outlined shapes: a pre-vote is the hollow form of the vote it asks about. */
const OUTLINES: ReadonlySet<Shape> = new Set(["ring", "box", "open-diamond", "open-triangle"]);
const SHAPES: Record<MessageKind, Shape> = {
  heartbeat: "dot",
  "pre-vote-request": "open-diamond",
  "pre-vote": "open-triangle",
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
    case "open-diamond":
      c.moveTo(x, y - r * 1.2);
      c.lineTo(x + r, y);
      c.lineTo(x, y + r * 1.2);
      c.lineTo(x - r, y);
      c.closePath();
      break;
    case "triangle":
    case "open-triangle":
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

/** Fills solid shapes and strokes outlined ones, so shape tells kinds apart without colour. */
function drawShape(c: CanvasRenderingContext2D, shape: Shape, x: number, y: number, r: number, colour: string): void {
  trace(c, shape, x, y, r);
  if (OUTLINES.has(shape)) {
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
  const paint = OUTLINES.has(shape) ? { fill: "none", stroke: colour, strokeWidth: 2 } : { fill: colour };
  return (
    <svg width="12" height="12" viewBox="-6 -6 12 12" aria-hidden>
      {shape === "dot" && <circle r="3" {...paint} />}
      {shape === "ring" && <circle r="4" {...paint} />}
      {(shape === "diamond" || shape === "open-diamond") && <path d="M0 -5.5 4.5 0 0 5.5 -4.5 0z" {...paint} />}
      {(shape === "triangle" || shape === "open-triangle") && <path d="M0 -5 4.5 3.5 -4.5 3.5z" {...paint} />}
      {(shape === "square" || shape === "box") && <rect x="-4" y="-4" width="8" height="8" {...paint} />}
    </svg>
  );
}

/** The ring around the node whose menu is open. */
function ring(c: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number, colour: string): void {
  c.beginPath();
  c.roundRect(x, y, width, height, radius);
  c.lineWidth = 1;
  c.strokeStyle = colour;
  c.setLineDash([2, 3]);
  c.stroke();
  c.setLineDash([]);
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

export function NetworkPanel({ view, flights, status, send }: { view: Screen; flights: Flights; status: ClusterStatus | undefined; send: Send }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  /** The node whose menu is open. */
  const [open, setOpen] = useState<string | undefined>(undefined);
  // The latest view and open menu, read by the animation loop without restarting it.
  const latest = useRef({ view, open });
  latest.current = { view, open };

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
    // The canvas takes its size from the stylesheet, which grows it on wide screens.
    const resize = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      const ratio = window.devicePixelRatio || 1;
      element.height = height * ratio;
      element.width = width * ratio;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      size = { width, height };
      setSize(size);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();

    let frame = 0;
    const draw = () => {
      frame = requestAnimationFrame(draw);
      const { view: { coordinators, workers, speed }, open } = latest.current;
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
        if (ELECTION_KINDS.has(dot.kind) && speed <= LABEL_AT_SPEED) {
          context.font = "500 10px ui-monospace, Menlo, monospace";
          context.textAlign = "left";
          context.textBaseline = "middle";
          context.fillStyle = colours[dot.kind];
          // Election labels sit above or below their dot by direction, so a vote and its request don't overlap.
          context.fillText(LABELS[dot.kind], x + 9, dot.from > dot.to ? y + 12 : y - 9);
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
        if (node.id === open) ring(context, p.x - 24, p.y - 24, 48, 48, 24, ink);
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
        if (node.id === open) ring(context, p.x - 30, p.y - 18, 60, 36, 6, ink);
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

  // Escape, or a click anywhere but the menu or a node, closes the menu; focus goes back to its node.
  const menu = useRef<HTMLDivElement>(null);
  const nodeButtons = useRef(new Map<string, HTMLButtonElement>());
  const closeMenu = () => {
    if (open) nodeButtons.current.get(open)?.focus();
    setOpen(undefined);
  };
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!menu.current?.contains(target) && !target.closest("[data-node]")) setOpen(undefined);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  const places = layout(view.coordinators.map((c) => c.id), view.workers.map((w) => w.id), size.width, size.height);
  const nodes = [
    ...view.coordinators.map((node) => ({ id: node.id, kind: "coordinator" as const, role: node.state === "starting" ? "starting" : node.staleLeader ? "leader, cut off" : node.state, actions: coordinatorActions(node, status) })),
    ...view.workers.map((node) => ({ id: node.id, kind: "worker" as const, role: node.down ? "killed" : node.starting ? "starting" : "worker", actions: workerActions(node, status !== undefined) })),
  ];
  const chosen = nodes.find((node) => node.id === open);
  const at = chosen && places.get(chosen.id);
  const summary = `${view.coordinators.length} coordinators, ${view.workers.length} workers${view.leader ? `, ${view.leader} leads` : ", no leader"}`;
  return (
    <>
      <div className="row between">
        <h2 className="label">Network</h2>
        <span className="mono muted note">dots run at {view.speed}x · click a node for its actions</span>
      </div>
      <div className="network-stage">
        <canvas ref={canvas} className="network-canvas" role="img" aria-label={`Network: ${summary}. Messages move between nodes as dots.`} />
        {nodes.map((node) => {
          const p = places.get(node.id);
          if (!p || size.width === 0) return null;
          const hit = NODE_HIT[node.kind];
          return (
            <button
              key={node.id}
              ref={(element) => {
                if (element) nodeButtons.current.set(node.id, element);
                else nodeButtons.current.delete(node.id);
              }}
              type="button"
              className="node-hit"
              data-node={node.id}
              aria-haspopup="dialog"
              aria-expanded={open === node.id}
              aria-label={`${node.id}, ${node.kind}, ${node.role}: actions`}
              style={{ left: p.x - hit.width / 2, top: p.y - hit.height / 2, width: hit.width, height: hit.height }}
              onClick={() => setOpen(open === node.id ? undefined : node.id)}
            />
          );
        })}
        {chosen && at && (
          <div ref={menu} className="node-menu" role="dialog" aria-label={`${chosen.id} actions`} style={menuPlace(at, chosen.kind, size) as CSSProperties}>
            <p className="node-menu-head">
              <span className="name mono">{chosen.id}</span>
              <span className="role">{chosen.role}</span>
            </p>
            <ActionButtons actions={chosen.actions} send={send} onDone={closeMenu} />
          </div>
        )}
      </div>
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
