// The cluster's control socket: a Unix domain socket that only the local user
// can open (mode 0600), so file permissions are the authentication.
//
// One JSON object per line each way. A request is a chaos command, such as
// {"type":"slow","worker":"worker-2","ms":3000}; the reply is
// {"ok":true,"did":"...","status":{...}} or {"ok":false,"error":"..."}.
// A connection may send any number of requests; replies come in order.
import { chmodSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { parseChaosCommand, type ChaosCommand } from "./command.js";

export type ControlReply = { ok: true; did: string; status?: unknown } | { ok: false; error: string };

/** Longest request line accepted, in bytes. */
const MAX_LINE = 64 * 1024;

/** Reads newline-delimited JSON from a socket. */
function lines(socket: Socket, onLine: (line: string) => void): void {
  let buffered = "";
  socket.setEncoding("utf8");
  socket.on("data", (data: string) => {
    buffered += data;
    if (buffered.length > MAX_LINE && !buffered.includes("\n")) return void socket.destroy();
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      onLine(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
    }
  });
}

/** Listens on `path`, readable and writable by this user only, and answers each command with `handle`. */
export async function serveControl(path: string, handle: (command: ChaosCommand) => Promise<ControlReply>): Promise<Server> {
  rmSync(path, { force: true });
  const server = createServer((socket) => {
    socket.on("error", () => {});
    let queue = Promise.resolve();
    lines(socket, (line) => {
      queue = queue.then(async () => {
        let reply: ControlReply;
        try {
          const parsed = parseChaosCommand(JSON.parse(line));
          reply = parsed.ok ? await handle(parsed.value) : { ok: false, error: parsed.error };
        } catch (error) {
          reply = { ok: false, error: error instanceof SyntaxError ? "not JSON" : String(error) };
        }
        if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
      });
    });
  });
  // The socket is created with no access for others, so there is no moment it is open to them.
  const umask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => resolve());
    });
  } finally {
    process.umask(umask);
  }
  chmodSync(path, 0o600);
  return server;
}

/** Sends one command to the control socket at `path` and returns the reply. */
export function sendControl(path: string, command: ChaosCommand): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`${JSON.stringify(command)}\n`));
    lines(socket, (line) => {
      socket.end();
      try {
        resolve(JSON.parse(line) as ControlReply);
      } catch (error) {
        reject(error);
      }
    });
  });
}
