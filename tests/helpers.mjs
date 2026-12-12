import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function spawnConnector(overrides = {}) {
  const child = spawn(process.execPath, ["src/index.js"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PRIMEZ_BRIDGE_PORT: "0",
      PRIMEZ_MCP_KEY: "",
      PRIMEZ_MCP_URL: "",
      ...overrides,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buffer = "";
  let nextId = 1;
  const waiters = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = waiters.get(message.id);
      if (waiter) {
        waiters.delete(message.id);
        waiter(message);
      }
    }
  });

  function send(message) {
    child.stdin.write(JSON.stringify(message) + "\n");
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve) => {
      waiters.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async function initialize() {
    const result = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "connector-tests", version: "0.1.0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return result;
  }

  function callTool(name, args = {}) {
    return request("tools/call", { name, arguments: args });
  }

  function resultText(message) {
    return message?.result?.content?.map((c) => c.text ?? "").join("\n") ?? JSON.stringify(message);
  }

  function close() {
    child.kill();
  }

  return { child, request, initialize, callTool, resultText, close };
}
