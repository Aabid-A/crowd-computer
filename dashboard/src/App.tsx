// The cluster view: the network with messages moving between nodes, the
// frame's tiles, coordinators and workers, chaos controls and a log, redrawn
// from what the bridge sends.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { ChaosCommand } from "../../src/chaos/command.js";
import { SPEED } from "../../src/chaos/command.js";
import { colourValues } from "../../src/jobs/mandelbrot.js";
import { useLive, type TileStore } from "./live.js";
import { NetworkPanel } from "./NetworkPanel.js";
import { isolate, screen, workerSlot, type Connection, type Banner, type CoordinatorView, type FrameView, type LogLine, type TileView, type WorkerView } from "./view.js";

/** What Slow sets a worker to, against the cluster's normal 300 ms per tile. */
const SLOW_MS = 3000;
const NORMAL_MS = 300;

type Send = (command: ChaosCommand) => void;

export function App() {
  const { state, tiles, flights, send } = useLive();
  const view = screen(state);
  const live = state.connection === "live" && state.status !== undefined;
  return (
    <div className="app" style={{ "--speed": view.speed } as CSSProperties}>
      <header className="bar">
        <h1>Crowd Computer</h1>
        <dl className="facts">
          <Fact label="Link" value={state.connection} tone={state.connection === "live" ? "live" : state.connection === "lost" ? "fault" : undefined} />
          <Fact label="Leader" value={view.leader ?? "none"} />
          <Fact label="Term" value={view.term ?? "-"} />
          <Fact label="Speed" value={`${view.speed}x`} />
        </dl>
      </header>
      <BannerLine banner={view.banner} onHeal={() => send({ type: "heal" })} />
      <main className={`layout ${state.connection === "lost" ? "stale" : ""}`}>
        <section className="panel network" aria-label="Network">
          <NetworkPanel view={view} flights={flights} />
        </section>
        <section className="panel frame" aria-label="Frame">
          <FramePanel frame={view.frame} tiles={tiles} workers={state.status?.workers ?? []} waiting={state.status === undefined ? state.connection : undefined} />
        </section>
        <section className="panel controls" aria-label="Controls">
          <SpeedSlider speed={view.speed} disabled={!live} send={send} />
          <div className="row">
            <span className="label">Job</span>
            <button type="button" className="primary" disabled={!live || !view.leader || view.zoomRendering !== undefined} onClick={() => send({ type: "new-job" })}>New job</button>
            <span className="muted note">
              {view.zoomRendering ? `One zoom at a time: ${view.zoomRendering} is still rendering` : "A colour Mandelbrot zoom, 4 frames of 512x512"}
            </span>
          </div>
          <div className="row">
            <span className="label">Partition</span>
            <button type="button" disabled={!live || view.banner.kind !== "partitioned"} onClick={() => send({ type: "heal" })}>Heal</button>
          </div>
        </section>
        <section className="panel nodes" aria-label="Nodes">
          <h2 className="label">Coordinators</h2>
          <ul className="cards">
            {view.coordinators.map((c) => (
              <CoordinatorCard key={c.id} node={c} send={send} disabled={!live} onIsolate={() => state.status && send({ type: "partition", groups: isolate(state.status, c.id) })} />
            ))}
          </ul>
          <div className="row between">
            <h2 className="label">Workers</h2>
            <button type="button" disabled={!live} onClick={() => send({ type: "add-worker" })}>Add worker</button>
          </div>
          <ul className="cards">
            {view.workers.map((w, n) => <WorkerCard key={w.id} node={w} slot={n} send={send} disabled={!live} />)}
          </ul>
          {view.coordinators.length === 0 && <p className="muted">Waiting for the first report from the cluster.</p>}
        </section>
        <section className="panel log" aria-label="Log">
          <h2 className="label">Log</h2>
          <EventLog events={state.events} />
        </section>
      </main>
    </div>
  );
}

function Fact({ label, value, tone }: { label: string; value: string | number; tone?: "live" | "fault" | undefined }) {
  return (
    <div className="fact">
      <dt className="label">{label}</dt>
      <dd className={`mono ${tone ?? ""}`}>
        {tone && <span className={`dot ${tone}`} aria-hidden />}
        {value}
      </dd>
    </div>
  );
}

function BannerLine({ banner, onHeal }: { banner: Banner; onHeal: () => void }) {
  switch (banner.kind) {
    case "none":
      return null;
    case "connecting":
      return <p className="banner" role="status">Connecting to the cluster...</p>;
    case "lost":
      return (
        <p className="banner fault" role="alert">
          <strong>Lost the cluster.</strong> Start it with <code>npm run cluster</code>, then open the new URL it prints.
        </p>
      );
    case "empty":
      return <p className="banner" role="status">No job yet. The leader submits the frame once it is elected.</p>;
    case "partitioned":
      return (
        <p className="banner fault" role="status">
          <strong>Partition</strong>
          <span className="mono">{banner.groups.map((group) => group.join(", ")).join("  |  ")}</span>
          <button type="button" onClick={onHeal}>Heal</button>
        </p>
      );
  }
}

function Crown() {
  return (
    <svg className="crown" viewBox="0 0 16 12" width="16" height="12" aria-hidden>
      <path d="M1 11h14M2 9 1 2l4 3 3-4 3 4 4-3-1 7z" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
    </svg>
  );
}

function SideTag({ side }: { side: number | undefined }) {
  return side === undefined ? null : <span className="tag fault">Side {side}</span>;
}

function CoordinatorCard({ node, send, disabled, onIsolate }: { node: CoordinatorView; send: Send; disabled: boolean; onIsolate: () => void }) {
  const down = node.state === "down" || node.state === "starting";
  const dead = node.state === "down";
  const leader = node.state === "leader" && !node.staleLeader;
  return (
    <li className={`card ${node.state === "down" ? "down" : ""} ${leader ? "leader" : ""}`}>
      <div className="head">
        <span className="name mono">{node.id}</span>
        {leader && <Crown />}
        <span className={`role ${leader ? "live" : down ? "fault" : ""}`}>
          {node.state === "down" ? "down" : node.state === "starting" ? "starting" : node.staleLeader ? "leader, cut off" : node.state}
        </span>
      </div>
      <dl className="stats mono">
        <dt>Term</dt>
        <dd>{node.term ?? "-"}</dd>
        <dt>Commit</dt>
        <dd>{node.commitIndex ?? "-"}</dd>
      </dl>
      <div className="tags"><SideTag side={node.side} /></div>
      <div className="actions">
        {dead ? (
          <button type="button" disabled={disabled} onClick={() => send({ type: "restart", node: node.id })}>Restart</button>
        ) : (
          <button type="button" disabled={disabled || down} onClick={() => send({ type: "kill", node: node.id })}>Kill</button>
        )}
        <button type="button" disabled={disabled || down || node.side !== undefined} onClick={onIsolate}>Isolate</button>
      </div>
    </li>
  );
}

function WorkerCard({ node, slot, send, disabled }: { node: WorkerView; slot: number; send: Send; disabled: boolean }) {
  const slow = (node.msPerTile ?? 0) >= SLOW_MS;
  const liar = node.lying || node.caught;
  return (
    <li className={`card ${node.down ? "down" : ""}`} style={tint(slot)}>
      <div className="head">
        <span className="swatch worker" aria-hidden />
        <span className="name mono">{node.id}</span>
        <span className={`role ${node.down ? "fault" : ""}`}>{node.down ? "killed" : node.starting ? "starting" : node.tile !== undefined ? `tile ${node.tile}` : "idle"}</span>
      </div>
      <p className="heartbeat mono">
        <span key={node.beat} className={`pulse ${node.fresh ? "live" : "late"}`} aria-hidden />
        {node.heartbeatMs === undefined ? "no heartbeat" : `heartbeat ${Math.round(node.heartbeatMs)} ms${node.fresh ? "" : ", late"}`}
      </p>
      <dl className="stats mono">
        <dt>To</dt>
        <dd>{node.target ?? "-"}</dd>
        <dt>Pace</dt>
        <dd>{node.msPerTile === undefined ? "-" : `${node.msPerTile} ms/tile`}</dd>
        <dt>Tiles</dt>
        <dd>{node.computed}</dd>
      </dl>
      <div className="tags">
        {liar && <span className="tag fault">{node.caught ? "Liar, caught" : "Liar"}</span>}
        {slow && <span className="tag">Slow</span>}
        <SideTag side={node.side} />
      </div>
      <div className="actions">
        {node.down ? (
          <button type="button" disabled={disabled} onClick={() => send({ type: "restart", node: node.id })}>Restart</button>
        ) : (
          <button type="button" disabled={disabled || node.starting} onClick={() => send({ type: "kill", node: node.id })}>Kill</button>
        )}
        <button type="button" disabled={disabled || node.down || node.starting} onClick={() => send({ type: "slow", worker: node.id, ms: slow ? NORMAL_MS : SLOW_MS })}>
          {slow ? "Restore pace" : "Slow"}
        </button>
        <button type="button" disabled={disabled || node.down || node.starting} onClick={() => send({ type: "lie", worker: node.id, on: !node.lying })}>
          {node.lying ? "Stop lying" : "Lie"}
        </button>
      </div>
    </li>
  );
}

/** A worker's tint, from its slot: the same colour on its card, its node and the tiles it renders. */
const WORKER_TINTS = 8;
const tint = (slot: number) => ({ "--tint": `var(--worker-${slot % WORKER_TINTS})` }) as CSSProperties;

function FramePanel({ frame, tiles, workers, waiting }: { frame: FrameView | undefined; tiles: TileStore; workers: readonly string[]; waiting: Connection | undefined }) {
  if (!frame) {
    const note = waiting === "connecting" ? "Connecting..." : waiting === "lost" ? "No report from the cluster" : "No job yet";
    return (
      <>
        <h2 className="label">Frame</h2>
        <div className="grid empty"><p className="muted">{note}</p></div>
      </>
    );
  }
  return (
    <>
      <div className="row between">
        <h2 className="label">
          Frame <span className="mono muted">{frame.job.id}</span>
        </h2>
        <p className="counter mono" aria-label={`Frame ${frame.frame} of ${frame.frames}`}>
          <span className="live">{frame.frame}</span> / {frame.frames}
        </p>
      </div>
      <div className="grid" style={{ gridTemplateColumns: `repeat(${frame.columns}, 1fr)` }}>
        {frame.tiles.map((tile) => (
          <Tile key={`${frame.job.id}/${tile.index}`} tile={tile} frame={frame} slot={workerSlot(workers, tile.workers[0] ?? "")} iterations={tiles.get(`${frame.job.id}/${tile.index}`)} />
        ))}
      </div>
      <p className="progress mono">
        <span className="live">{frame.verified}</span> / {frame.tiles.length} tiles verified
      </p>
      <ul className="legend mono">
        <li><span className="swatch verified" aria-hidden /> verified</li>
        <li><span className="swatch leased" aria-hidden /> rendering, tinted by worker</li>
        <li><span className="swatch open" aria-hidden /> open</li>
        <li><span className="swatch rejected" aria-hidden /> a liar's result rejected (flashes)</li>
      </ul>
    </>
  );
}

function Tile({ tile, frame, slot, iterations }: { tile: TileView; frame: FrameView; slot: number; iterations: Uint16Array | undefined }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // Only tiles verified while the page is open fill in; the rest arrive still.
  const verifiedAtLoad = useRef(tile.state === "verified");
  const size = frame.job.tileSize;
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context || !iterations || iterations.length !== size * size) return;
    context.putImageData(new ImageData(colourValues(frame.job, iterations) as Uint8ClampedArray<ArrayBuffer>, size, size), 0, 0);
  }, [iterations, size, frame.job]);
  const who = tile.workers.join(", ");
  const label = `Tile ${tile.index}: ${tile.state}${who ? ` by ${who}` : ""}${tile.rejected.length ? `, rejected ${tile.rejected.join(", ")}` : ""}`;
  return (
    <div className={`tile ${tile.state} ${tile.rejected.length ? "rejected" : ""} ${verifiedAtLoad.current ? "" : "fills"}`} style={tile.state === "leased" ? tint(slot) : undefined} title={label} aria-label={label} role="img">
      {tile.state === "verified" && <canvas ref={canvas} width={size} height={size} />}
      {tile.state === "leased" && <span className="mono">{tile.workers.map((w) => w.replace(/^worker-/, "w")).join(" ")}</span>}
    </div>
  );
}

function SpeedSlider({ speed, disabled, send }: { speed: number; disabled: boolean; send: Send }) {
  const [value, setValue] = useState(speed);
  useEffect(() => setValue(speed), [speed]);
  return (
    <div className="row">
      <label className="label" htmlFor="speed">Speed</label>
      <input
        id="speed"
        type="range"
        min={SPEED.min}
        max={SPEED.max}
        step={0.05}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const scale = Math.round(Number(event.target.value) * 100) / 100;
          setValue(scale);
          send({ type: "speed", scale });
        }}
      />
      <output htmlFor="speed" className="mono">{value.toFixed(2)}x</output>
    </div>
  );
}

function EventLog({ events }: { events: LogLine[] }) {
  if (events.length === 0) return <p className="muted">Nothing yet. Leader changes, faults and commands show here.</p>;
  return (
    <ol className="events mono" aria-live="polite">
      {events.map((event) => (
        <li key={event.id} className={event.fault ? "fault" : ""}>{event.text}</li>
      ))}
    </ol>
  );
}
