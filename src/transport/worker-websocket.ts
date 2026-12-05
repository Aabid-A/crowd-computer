// Workers over WebSockets, apart from the coordinators' own connections.
// Workers are untrusted: they hold no cluster token, and nothing they send
// can reach Raft, because a coordinator listens for them on another address
// and accepts only worker messages there (docs/PROTOCOL.md).
import { WebSocket, WebSocketServer } from "ws";
import type { CoordinatorReply, WorkerChannelMessage, WorkerMessage } from "../protocol/messages.js";
import { parseCoordinatorReply, parseWorkerMessage } from "../protocol/parse.js";
import type { Endpoint, NodeId, Receive, Transport } from "./transport.js";
import { MAX_FRAME_BYTES } from "./websocket.js";

/** Decodes and checks one frame, or returns undefined to drop it. */
function decode<M>(data: unknown, parse: (value: unknown) => { ok: true; message: M } | { ok: false }): M | undefined {
  try {
    const parsed = parse(JSON.parse(String(data)));
    return parsed.ok ? parsed.message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A coordinator's side: listens on `address` and names each worker connection
 * `w<n>`. A worker never names itself, so it cannot pose as another.
 */
export class WorkerListener implements Transport<WorkerChannelMessage> {
  readonly #address: string;
  readonly #onListenError: (error: Error) => void;
  readonly #sockets = new Map<NodeId, WebSocket>();
  #listener: WebSocketServer | undefined;
  #connections = 0;
  readonly #remotePorts = new Map<NodeId, number>();

  constructor({ address, onListenError }: { address: string; onListenError: (error: Error) => void }) {
    this.#address = address;
    this.#onListenError = onListenError;
  }

  join(_id: NodeId, receive: Receive<WorkerMessage>): Endpoint<CoordinatorReply> {
    const { hostname, port } = new URL(this.#address);
    const listener = new WebSocketServer({ host: hostname, port: Number(port), maxPayload: MAX_FRAME_BYTES });
    this.#listener = listener;
    listener.on("error", this.#onListenError);
    listener.on("connection", (socket, request) => {
      const worker = `w${++this.#connections}`;
      this.#sockets.set(worker, socket);
      if (request.socket.remotePort !== undefined) this.#remotePorts.set(worker, request.socket.remotePort);
      socket.on("error", () => {});
      socket.on("close", () => {
        this.#sockets.delete(worker);
        this.#remotePorts.delete(worker);
      });
      socket.on("message", (data) => {
        const message = decode(data, parseWorkerMessage);
        if (message !== undefined) receive(worker, message);
      });
    });
    return {
      send: (worker, message) => {
        const socket = this.#sockets.get(worker);
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      },
    };
  }

  /**
   * Each connected worker's TCP port on its side. With WorkerConnector.ports,
   * it lets the cluster script tell which process a `w<n>` is, for the dashboard.
   */
  ports(): Record<NodeId, number> {
    return Object.fromEntries(this.#remotePorts);
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets.values()) socket.terminate();
    await new Promise((resolve) => (this.#listener ? this.#listener.close(resolve) : resolve(undefined)));
  }
}

/**
 * A worker's side: one connection to each coordinator it sends to, opened on
 * first send. As between coordinators, a message sent before its connection
 * opens is dropped; the next heartbeat goes through.
 */
export class WorkerConnector implements Transport<WorkerChannelMessage> {
  readonly #addresses: Readonly<Record<NodeId, string>>;
  readonly #sockets = new Map<NodeId, WebSocket>();
  readonly #localPorts = new Map<NodeId, number>();
  readonly #reaches: (from: NodeId, to: NodeId) => boolean;

  /**
   * `addresses` maps each coordinator id to its worker address. `reaches`
   * says whether a message may pass between the worker and a coordinator; a
   * chaos partition. Everything does by default.
   */
  constructor(addresses: Readonly<Record<NodeId, string>>, reaches: (from: NodeId, to: NodeId) => boolean = () => true) {
    this.#addresses = addresses;
    this.#reaches = reaches;
  }

  join(id: NodeId, receive: Receive<CoordinatorReply>): Endpoint<WorkerMessage> {
    return {
      send: (to, message) => {
        const url = this.#addresses[to];
        if (!url || !this.#reaches(id, to)) return;
        const socket = this.#sockets.get(to);
        if (socket?.readyState === WebSocket.OPEN) return socket.send(JSON.stringify(message));
        if (socket?.readyState === WebSocket.CONNECTING) return;
        const opened = new WebSocket(url, { maxPayload: MAX_FRAME_BYTES });
        opened.on("error", () => {});
        opened.on("upgrade", (response) => {
          if (response.socket.localPort !== undefined) this.#localPorts.set(to, response.socket.localPort);
        });
        opened.on("message", (data) => {
          const reply = decode(data, parseCoordinatorReply);
          if (reply !== undefined && this.#reaches(to, id)) receive(to, reply);
        });
        this.#sockets.set(to, opened);
      },
    };
  }

  /** This worker's TCP port on its connection to each coordinator; see WorkerListener.ports. */
  ports(): Record<NodeId, number> {
    return Object.fromEntries([...this.#localPorts].filter(([to]) => this.#sockets.get(to)?.readyState === WebSocket.OPEN));
  }

  close(): void {
    for (const socket of this.#sockets.values()) socket.terminate();
  }
}
