// The dashboard bridge: serves the built dashboard and a WebSocket that streams
// the cluster's state and takes chaos commands, on 127.0.0.1 only.
//
// Any local process, and any web page open in the browser, can reach a local
// port, so every request needs the per-run token, from the URL the cluster
// prints or the cookie set when that URL is opened. Requests whose Host or
// Origin is not the dashboard's own are refused, which stops cross-site pages
// and DNS rebinding. The token lives in memory only.
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { parseChaosCommand, type ChaosCommand } from "./command.js";
import type { DashboardMessage, ReplyBody } from "./dashboard-messages.js";

export const TOKEN_COOKIE = "crowd_dashboard";
/** Largest message the dashboard may send, in bytes. */
const MAX_REQUEST = 16 * 1024;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export interface RequestFacts {
  host: string | undefined;
  origin: string | undefined;
  cookie: string | undefined;
  /** The `token` query parameter, if any. */
  queryToken: string | null;
}

/** Why a request is refused, or undefined if it may go ahead. */
export function refusal(facts: RequestFacts, token: string, port: number, { originRequired }: { originRequired: boolean }): string | undefined {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!facts.host || !hosts.includes(facts.host)) return "wrong Host";
  if (facts.origin === undefined ? originRequired : !hosts.some((host) => facts.origin === `http://${host}`)) return "wrong Origin";
  const given = facts.queryToken ?? cookieValue(facts.cookie, TOKEN_COOKIE);
  if (given === undefined || !sameSecret(given, token)) return "missing or wrong token";
  return undefined;
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function sameSecret(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function facts(request: IncomingMessage, url: URL): RequestFacts {
  return { host: request.headers.host, origin: request.headers.origin, cookie: request.headers.cookie, queryToken: url.searchParams.get("token") };
}

export interface DashboardOptions {
  /** 0 picks a free port. */
  port: number;
  token: string;
  /** The built dashboard, dashboard/dist. */
  staticDir: string;
  /** How often the cluster's state is pushed. */
  everyMs: number;
  /** The cluster's state; the `status` and `frames` of a status message. */
  snapshot: () => Omit<Extract<DashboardMessage, { type: "status" }>, "type">;
  /** A committed tile's values text. */
  iterations: (job: string, tile: number) => string | undefined;
  /** Runs a chaos command, as the control socket does. */
  handle: (command: ChaosCommand) => Promise<ReplyBody>;
}

export interface Dashboard {
  /** The URL to open, token included. */
  url: string;
  port: number;
  /** Sends a message to every open dashboard, such as the latest message events. */
  broadcast(message: DashboardMessage): void;
  close(): Promise<void>;
}

export async function serveDashboard(options: DashboardOptions): Promise<Dashboard> {
  const { token, staticDir } = options;
  let port = options.port;
  const root = resolve(staticDir);

  const send = (response: ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8", headers: Record<string, string> = {}) => {
    response.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": `default-src 'self'; connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; img-src 'self' data:; frame-ancestors 'none'`,
      ...headers,
    });
    response.end(body);
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://dashboard");
    const refused = refusal(facts(request, url), token, port, { originRequired: false });
    if (refused) return send(response, 403, `Forbidden (${refused}). Open the dashboard URL that npm run cluster printed.\n`);
    if (request.method !== "GET") return send(response, 405, "Method not allowed\n");
    // Trade the token in the URL for a cookie, so it leaves the address bar and history.
    if (url.searchParams.has("token")) {
      return send(response, 303, "", undefined, {
        Location: "/",
        "Set-Cookie": `${TOKEN_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`,
      });
    }
    // URL already percent-decodes dot segments and keeps the path under "/".
    const path = resolve(root, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
    if (!path.startsWith(root + sep)) return send(response, 404, "Not found\n");
    if (!existsSync(join(root, "index.html"))) return send(response, 503, "The dashboard is not built. Run: npm run dashboard:build\n");
    if (!existsSync(path) || !statSync(path).isFile()) return send(response, 404, "Not found\n");
    send(response, 200, readFileSync(path), TYPES[extname(path)] ?? "application/octet-stream");
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_REQUEST });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://dashboard");
    if (url.pathname !== "/live" || refusal(facts(request, url), token, port, { originRequired: true })) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => watch(ws));
  });

  const watch = (ws: WebSocket) => {
    const put = (message: DashboardMessage) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(message));
    /** Tiles whose pixels this connection already has, as "job/tile". */
    const sent = new Set<string>();
    const push = () => {
      const { status, frames } = options.snapshot();
      // Pixels first, so a tile the status calls verified can be drawn at once.
      for (const frame of frames) {
        for (const tile of Object.keys(frame.tiles).map(Number)) {
          const key = `${frame.job.id}/${tile}`;
          const iterations = sent.has(key) ? undefined : options.iterations(frame.job.id, tile);
          if (!iterations) continue;
          sent.add(key);
          put({ type: "tile", job: frame.job.id, tile, iterations });
        }
      }
      put({ type: "status", status, frames });
    };
    push();
    const timer = setInterval(push, options.everyMs);
    ws.on("close", () => clearInterval(timer));
    ws.on("error", () => ws.terminate());
    ws.on("message", (data) => {
      let id = 0;
      void (async () => {
        let reply: ReplyBody;
        try {
          const request: unknown = JSON.parse(String(data));
          if (typeof request !== "object" || request === null) throw new TypeError("a request must be an object");
          const { id: given, command } = request as { id?: unknown; command?: unknown };
          id = typeof given === "number" ? given : 0;
          const parsed = parseChaosCommand(command);
          reply = parsed.ok ? await options.handle(parsed.value) : { ok: false, error: parsed.error };
        } catch (error) {
          // Only the request's shape fails here; a failing command handler is reported as such.
          reply = { ok: false, error: error instanceof SyntaxError ? "not JSON" : error instanceof TypeError ? error.message : String(error) };
        }
        put({ type: "reply", id, reply });
        push();
      })();
    });
  };

  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(options.port, "127.0.0.1", () => done());
  });
  port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}/?token=${token}`,
    broadcast(message) {
      const text = JSON.stringify(message);
      for (const ws of sockets.clients) if (ws.readyState === ws.OPEN) ws.send(text);
    },
    close: () =>
      new Promise((done) => {
        for (const ws of sockets.clients) ws.terminate();
        sockets.close();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
