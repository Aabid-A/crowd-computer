export type NodeId = string;

export type Receive<M> = (from: NodeId, message: M) => void;

/** One node's way to send to the others. */
export interface Endpoint<M> {
  send(to: NodeId, message: M): void;
}

/** What nodes talk through. Delivery is not guaranteed. */
export interface Transport<M> {
  join(id: NodeId, receive: Receive<M>): Endpoint<M>;
}
