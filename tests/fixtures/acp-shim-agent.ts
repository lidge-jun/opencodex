/**
 * An ACP agent behind an npm `.cmd` shim. Like a real CLI it has a process of its own below it and ends at the end of
 * its input, unless SHIM_AGENT_STAYS is set. SHIM_AGENT_LOG gets a line for each start: the arguments, the directory,
 * the environment and both PIDs.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const { SHIM_AGENT_LOG: log = "", SHIM_AGENT_VERSION: version = "1.0.0", SHIM_AGENT_MODEL: model = "m", SHIM_AGENT_STAYS: stays, ...env } = process.env;
if (args.includes("--version")) {
  console.log(version);
  process.exit(0);
}
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore", windowsHide: true });
appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), env, pids: [process.pid, helper.pid] }) + "\n");

const send = (frame: object): void => { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n"); };
const configOptions = [{
  id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: model, name: model }],
}];
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
    const { id, method, params } = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (method === "initialize") {
      send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    } else if (method === "session/new") send({ id, result: { sessionId: "s", configOptions } });
    else if (method === "session/set_config_option") send({ id, result: { configOptions } });
    else if (method === "session/prompt") {
      send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "visible" } } } });
      if (!JSON.stringify(params).includes("wait for the cancel")) send({ id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => {
  if (stays) return;
  helper.kill();
  process.exit(0);
});
if (stays) setInterval(() => {}, 60_000);
