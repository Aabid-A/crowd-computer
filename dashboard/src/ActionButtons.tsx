// A node's action buttons, rendered on its card (App.tsx) and in its menu in the network view (NetworkPanel.tsx).
import type { ChaosCommand } from "../../src/chaos/command.js";
import type { NodeAction } from "./actions.js";

export type Send = (command: ChaosCommand) => void;

export function ActionButtons({ actions, send, onDone }: { actions: NodeAction[]; send: Send; onDone?: () => void }) {
  return (
    <div className="actions">
      {actions.map((action) => (
        <button
          key={action.label}
          type="button"
          disabled={action.disabled}
          onClick={() => {
            send(action.command);
            onDone?.();
          }}
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}
