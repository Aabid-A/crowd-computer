// The real transport: each node listens on its own address and opens one
// connection to every other node it sends to. A connection starts with
// `{"hello": <id>}`; after that each frame is one JSON message from that node.
import { WebSocket, WebSocketServer } from "ws";
import type { Endpoint, NodeId, Receive, Transport } from "./transport.js";

export interface WebSocketTransportOptions<M> {
  /** Every node's WebSocket URL, such as ws://127.0.0.1:4001. A node listens on the port of its own. */
  addresses: Readonly<Record<NodeId, string>>;
  /** Turns a decoded frame into a message, or undefined to drop it. */
  parse: (value: unknown) => M | undefined;
}

/**
 * Like the simulated transport, delivery is not guaranteed: a message sent
 * before its connection opens, or while the receiver is down, is dropped.
 * A closed connection is opened again on the next send.
 */
export class WebSocketTransport<M> implements Transport<M> {
  readonly #addresses: Readonly<Record<NodeId, string>>;
  readonly #parse: (value: unknown) => M | undefined;
  readonly #servers: WebSocketServer[] = [];
  readonly #sockets = new Set<WebSocket>();

  constructor({ addresses, parse }: WebSocketTransportOptions<M>) {
    this.#addresses = addresses;
    this.#parse = parse;
  }

  join(id: NodeId, receive: Receive<M>): Endpoint<M> {
    const address = this.#addresses[id];
    if (!address) throw new Error(`no address for node ${id}`);
    const { hostname, port } = new URL(address);
    const server = new WebSocketServer({ host: hostname, port: Number(port) });
    this.#servers.push(server);
    server.on("error", (error) => {
      throw error;
    });
    server.on("connection", (socket) => this.#accept(id, socket, receive));

    const outgoing = new Map<NodeId, WebSocket>();
    return {
      send: (to, message) => {
        const url = this.#addresses[to];
        if (!url || to === id) return;
        let socket = outgoing.get(to);
        if (!socket || socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) {
          socket = this.#track(new WebSocket(url));
          socket.on("open", () => socket!.send(JSON.stringify({ hello: id })));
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
    await Promise.all(this.#servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }

  /** Reads frames from a connection to `self`, attributed to the node that said hello. */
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
        const hello = (value as { hello?: unknown } | null)?.hello;
        if (typeof hello === "string" && hello !== self && Object.hasOwn(this.#addresses, hello)) from = hello;
        else socket.terminate();
        return;
      }
      const message = this.#parse(value);
      if (message !== undefined) receive(from, message);
    });
  }

  #track(socket: WebSocket): WebSocket {
    this.#sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => this.#sockets.delete(socket));
    return socket;
  }
}
