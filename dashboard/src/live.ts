// The WebSocket to the bridge in scripts/cluster.ts. The token cookie set when
// the printed URL was opened goes with it; the bridge refuses it otherwise.
import { useCallback, useEffect, useReducer, useRef } from "react";
import type { ChaosCommand } from "../../src/chaos/command.js";
import type { DashboardMessage } from "../../src/chaos/dashboard-messages.js";
import { decodeValues } from "../../src/protocol/values.js";
import { initialState, reduce } from "./view.js";

const RETRY_MS = 2000;

/** Committed tiles' values, by "job/tile". Kept out of React state: they only feed canvases. */
export type TileStore = Map<string, Uint16Array>;

export function useLive() {
  const [state, dispatch] = useReducer(reduce, initialState);
  const socket = useRef<WebSocket | undefined>(undefined);
  const tiles = useRef<TileStore>(new Map());
  const nextId = useRef(1);

  useEffect(() => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const ws = new WebSocket(`ws://${location.host}/live`);
      socket.current = ws;
      ws.onopen = () => dispatch({ type: "open" });
      ws.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as DashboardMessage;
        if (message.type === "tile") tiles.current.set(`${message.job}/${message.tile}`, decodeValues(message.iterations));
        else dispatch({ type: "message", message });
      };
      ws.onclose = () => {
        if (stopped) return;
        dispatch({ type: "lost" });
        retry = setTimeout(connect, RETRY_MS);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket.current?.close();
    };
  }, []);

  const send = useCallback((command: ChaosCommand) => {
    socket.current?.send(JSON.stringify({ id: nextId.current++, command }));
  }, []);

  return { state, tiles: tiles.current, send };
}
