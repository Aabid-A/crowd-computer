import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { ChaosCommand } from "./command.js";
import { refusal, serveDashboard, TOKEN_COOKIE, type Dashboard } from "./dashboard.js";
import type { DashboardMessage } from "./dashboard-messages.js";

const TOKEN = "a".repeat(64);
const PORT = 4300;
const good = { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}`, cookie: undefined, queryToken: TOKEN };

describe("dashboard request checks", () => {
  it("lets in the dashboard's own pages with the token, from the URL or the cookie", () => {
    expect(refusal(good, TOKEN, PORT, { originRequired: true })).toBeUndefined();
    expect(refusal({ ...good, host: `localhost:${PORT}`, origin: undefined }, TOKEN, PORT, { originRequired: false })).toBeUndefined();
    expect(refusal({ ...good, queryToken: null, cookie: `x=1; ${TOKEN_COOKIE}=${TOKEN}` }, TOKEN, PORT, { originRequired: true })).toBeUndefined();
  });

  it("refuses a missing or wrong token", () => {
    expect(refusal({ ...good, queryToken: null }, TOKEN, PORT, { originRequired: true })).toMatch(/token/);
    expect(refusal({ ...good, queryToken: "b".repeat(64) }, TOKEN, PORT, { originRequired: true })).toMatch(/token/);
    expect(refusal({ ...good, queryToken: "a" }, TOKEN, PORT, { originRequired: true })).toMatch(/token/);
  });

  it("refuses other sites and rebound host names", () => {
    expect(refusal({ ...good, origin: "https://evil.example" }, TOKEN, PORT, { originRequired: false })).toMatch(/Origin/);
    expect(refusal({ ...good, origin: `http://127.0.0.1:${PORT}.evil.example` }, TOKEN, PORT, { originRequired: false })).toMatch(/Origin/);
    expect(refusal({ ...good, host: `evil.example:${PORT}` }, TOKEN, PORT, { originRequired: false })).toMatch(/Host/);
    expect(refusal({ ...good, host: undefined }, TOKEN, PORT, { originRequired: false })).toMatch(/Host/);
    // A WebSocket must come from a page, which always sends an Origin.
    expect(refusal({ ...good, origin: undefined }, TOKEN, PORT, { originRequired: true })).toMatch(/Origin/);
  });
});

describe("dashboard bridge", () => {
  let dashboard: Dashboard;
  let dir: string;
  const handled: ChaosCommand[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "dashboard-"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>dashboard</title>");
    dashboard = await serveDashboard({
      port: 0,
      token: TOKEN,
      staticDir: dir,
      everyMs: 1000,
      snapshot: () => ({
        status: { partition: null, speed: 1, coordinators: ["a"], workers: [], down: [], nodes: {} },
        frames: [{ job: { id: "j", width: 2, height: 1, tileSize: 1, centerX: 0, centerY: 0, pixelSize: 1, maxIterations: 9 }, tiles: { 0: { workers: ["w1", "w2"], rejected: [] } } }],
      }),
      iterations: (job, tile) => (job === "j" && tile === 0 ? "AwA=" : undefined),
      handle: async (command) => {
        handled.push(command);
        return { ok: true, did: command.type };
      },
    });
  });
  afterAll(async () => {
    await dashboard.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (path: string, headers: Record<string, string>) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port: dashboard.port, path, headers }, (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => done({ status: response.statusCode ?? 0, headers: response.headers, body }));
      });
      req.on("error", fail);
      req.end();
    });
  const host = () => `127.0.0.1:${dashboard.port}`;

  it("trades the token in the URL for a cookie, then serves the page", async () => {
    const first = await get(`/?token=${TOKEN}`, { Host: host() });
    expect(first.status).toBe(303);
    expect(String(first.headers["set-cookie"])).toContain(`${TOKEN_COOKIE}=${TOKEN}; HttpOnly; SameSite=Strict`);
    const page = await get("/", { Host: host(), Cookie: `${TOKEN_COOKIE}=${TOKEN}` });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>dashboard</title>");
  });

  it("refuses requests without the token or from another Host", async () => {
    expect((await get("/", { Host: host() })).status).toBe(403);
    expect((await get(`/?token=${TOKEN}`, { Host: `evil.example:${dashboard.port}` })).status).toBe(403);
    expect((await get("/../../etc/passwd", { Host: host(), Cookie: `${TOKEN_COOKIE}=${TOKEN}` })).status).toBe(404);
  });

  const open = (origin: string, token = TOKEN) =>
    new WebSocket(`ws://${host()}/live?token=${token}`, { origin });

  it("streams state and tiles, and runs commands through the chaos parser", async () => {
    const ws = open(`http://${host()}`);
    const messages: DashboardMessage[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(String(data)) as DashboardMessage));
    await new Promise((done) => ws.once("open", done));
    ws.send(JSON.stringify({ id: 1, command: { type: "speed", scale: 0.5 } }));
    ws.send(JSON.stringify({ id: 2, command: { type: "speed", scale: 5 } }));
    ws.send("null");
    ws.send("[1]x");
    await expect.poll(() => messages.filter((m) => m.type === "reply").length).toBe(4);
    dashboard.broadcast({ type: "messages", events: [{ kind: "vote", from: "b", to: "a", count: 1 }] });
    await expect.poll(() => messages.filter((m) => m.type === "messages")).toEqual([{ type: "messages", events: [{ kind: "vote", from: "b", to: "a", count: 1 }] }]);
    ws.close();

    expect(messages.slice(0, 2).map((m) => m.type)).toEqual(["tile", "status"]);
    // Each tile's pixels go to a connection once.
    expect(messages.filter((m) => m.type === "tile")).toEqual([{ type: "tile", job: "j", tile: 0, iterations: "AwA=" }]);
    expect(handled).toEqual([{ type: "speed", scale: 0.5 }]);
    const reply = (id: number) => messages.find((m) => m.type === "reply" && m.id === id);
    expect(reply(1)).toEqual({ type: "reply", id: 1, reply: { ok: true, did: "speed" } });
    expect(reply(2)).toMatchObject({ type: "reply", id: 2, reply: { ok: false } });
    // Malformed requests get a plain error, not a stack trace.
    const errors = messages.flatMap((m) => (m.type === "reply" && m.id === 0 && !m.reply.ok ? [m.reply.error] : []));
    expect(errors.sort()).toEqual(["a request must be an object", "not JSON"]);
  });

  it("refuses a WebSocket from another site or without the token", async () => {
    for (const ws of [open("https://evil.example"), open(`http://${host()}`, "wrong")]) {
      await expect(new Promise((done, fail) => (ws.on("open", () => fail(new Error("opened"))), ws.on("error", done)))).resolves.toBeDefined();
    }
  });
});
