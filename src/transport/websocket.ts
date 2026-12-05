// The real transport: each node listens on its own address and opens one
// connection to every other node it sends to. A connection starts with
// `{"hello": <id>, "token": <cluster token>}`; after that each frame is one
// JSON message from that node.
import { timingSafeEqual } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import type { Endpoint, NodeId, Receive, Transport } from "./transport.js";

export interface WebSocketTransportOptions<M> {
  /** Every node's WebSocket URL, such as ws://127.0.0.1:4001. A node listens on the port of its own. */
  addresses: Readonly<Record<NodeId, string>>;
  /** Turns a decoded frame into a message, or undefined to drop it. */
  parse: (value: unknown) => M | undefined;
  /** A secret every node in the cluster shares. A connection without it is closed. */
  token: string;
  /** Called if a node cannot listen, such as on a busy port. */
  onListenError: (id: NodeId, address: string, error: Error) => void;
  /** Whether a message from one node may reach another; a chaos partition. Everything does by default. */
  reaches?: (from: NodeId, to: NodeId) => boolean;
}

const everywhere = () => true;

/** Frames larger than this close the connection. */
export const MAX_FRAME_BYTES = 1024 * 1024;

/**
 * Like the simulated transport, delivery is not guaranteed: a message sent
 * before its connection opens, or while the receiver is down, is dropped.
 * A closed connection is opened again on the next send.
 */
export class WebSocketTransport<M> implements Transport<M> {
  readonly #addresses: Readonly<Record<NodeId, string>>;
  readonly #parse: (value: unknown) => M | undefined;
  readonly #token: Buffer;
  readonly #onListenError: WebSocketTransportOptions<M>["onListenError"];
  readonly #reaches: (from: NodeId, to: NodeId) => boolean;
  readonly #listeners: WebSocketServer[] = [];
  readonly #sockets = new Set<WebSocket>();

  constructor({ addresses, parse, token, onListenError, reaches = everywhere }: WebSocketTransportOptions<M>) {
    this.#reaches = reaches;
    this.#addresses = addresses;
    this.#parse = parse;
    this.#token = Buffer.from(token);
    this.#onListenError = onListenError;
  }

  join(id: NodeId, receive: Receive<M>): Endpoint<M> {
    const address = this.#addresses[id];
    if (!address) throw new Error(`no address for node ${id}`);
    const { hostname, port } = new URL(address);
    const listener = new WebSocketServer({ host: hostname, port: Number(port), maxPayload: MAX_FRAME_BYTES });
    this.#listeners.push(listener);
    listener.on("error", (error) => this.#onListenError(id, address, error));
    listener.on("connection", (socket) => this.#accept(id, socket, receive));

    const outgoing = new Map<NodeId, WebSocket>();
    return {
      send: (to, message) => {
        const url = this.#addresses[to];
        if (!url || to === id || !this.#reaches(id, to)) return;
        let socket = outgoing.get(to);
        if (!socket || socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) {
          socket = this.#track(new WebSocket(url, { maxPayload: MAX_FRAME_BYTES }));
          const token = this.#token.toString();
          socket.on("open", () => socket!.send(JSON.stringify({ hello: id, token })));
          outgoing.set(to, socket);
          return;
        }
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      },
    };
  }

  /** Stops listening and closes every connection. */
  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.terminate();
    await Promise.all(this.#listeners.map((listener) => new Promise((resolve) => listener.close(resolve))));
  }

  /** Reads frames from a connection to `self`, attributed to the node that said hello with the token. */
  #accept(self: NodeId, socket: WebSocket, receive: Receive<M>): void {
    this.#track(socket);
    let from: NodeId | undefined;
    socket.on("message", (data) => {
      let value: unknown;
      try {
        value = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (from === undefined) {
        const { hello, token } = (value ?? {}) as { hello?: unknown; token?: unknown };
        const known = typeof hello === "string" && hello !== self && Object.hasOwn(this.#addresses, hello);
        if (known && this.#holdsToken(token)) from = hello;
        else socket.terminate();
        return;
      }
      const message = this.#parse(value);
      if (message !== undefined && this.#reaches(from, self)) receive(from, message);
    });
  }

  #holdsToken(token: unknown): boolean {
    if (typeof token !== "string") return false;
    const given = Buffer.from(token);
    return given.length === this.#token.length && timingSafeEqual(given, this.#token);
  }

  #track(socket: WebSocket): WebSocket {
    this.#sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => this.#sockets.delete(socket));
    return socket;
  }
}
