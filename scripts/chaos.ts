// Injects failures into a cluster that scripts/cluster.ts is running:
//   npm run chaos -- kill <node>                      it stays down until restarted
//   npm run chaos -- restart <node>
//   npm run chaos -- add-worker
//   npm run chaos -- new-job                          a colour Mandelbrot zoom, several frames
//   npm run chaos -- slow <worker> <ms per tile>
//   npm run chaos -- lie <worker> [on|off]
//   npm run chaos -- partition <group>|<group>      e.g. "a|b,c,worker-1"
//   npm run chaos -- heal
//   npm run chaos -- speed <0.1 to 1>                 slow motion for the whole cluster
//   npm run chaos -- status
// It talks to the cluster's control socket, which only this user can open.
import { parseChaosArgs } from "../src/chaos/command.js";
import { sendControl } from "../src/chaos/control.js";
import { CONTROL_SOCKET } from "./addresses.js";

const parsed = parseChaosArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(parsed.error);
  process.exit(2);
}
try {
  const reply = await sendControl(CONTROL_SOCKET, parsed.value);
  if (!reply.ok) {
    console.error(`[chaos] ${reply.error}`);
    process.exit(1);
  }
  console.log(`[chaos] ${reply.did}`);
  if (reply.status !== undefined) console.log(JSON.stringify(reply.status, null, 2));
} catch (error) {
  console.error(`[chaos] cannot reach the cluster at ${CONTROL_SOCKET}; is npm run cluster running? (${String(error)})`);
  process.exit(1);
}
