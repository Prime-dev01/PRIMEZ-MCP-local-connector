import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnConnector } from "./helpers.mjs";

let mockCloud;
let cloudUrl;
let fixture;
let conn;
const cloudCalls = [];

before(async () => {
  mockCloud = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const record = { authorization: req.headers.authorization ?? null, ...body };
    cloudCalls.push(record);
    const reply = (value) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (body.method === "tools/list") {
      // execute_script is deliberately advertised by the mock cloud: the
      // connector must NOT forward it (allowlist is read-only diagnostics).
      return reply({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            { name: "get_game_info" },
            { name: "get_players" },
            { name: "execute_script" },
          ],
        },
      });
    }
    if (body.method === "tools/call") {
      return reply({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ from: "cloud", tool: body.params?.name }) }],
        },
      });
    }
    return reply({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown method" } });
  });
  await new Promise((resolve) => mockCloud.listen(0, "127.0.0.1", resolve));
  cloudUrl = `http://127.0.0.1:${mockCloud.address().port}/mcp`;

  fixture = await fs.mkdtemp(path.join(os.tmpdir(), "primez-cloud-test-"));
  conn = spawnConnector({
    PRIMEZ_PROJECT_ROOT: fixture,
    PRIMEZ_MCP_URL: cloudUrl,
    PRIMEZ_MCP_KEY: "test-key-123",
  });
  await conn.initialize();
});

after(async () => {
  conn.close();
  mockCloud.close();
  await fs.rm(fixture, { recursive: true, force: true });
});

test("bridge_status reports cloud configured", async () => {
  const msg = await conn.callTool("bridge_status", {});
  const text = conn.resultText(msg);
  assert.match(text, /"configured": true/);
  assert.ok(text.includes("/mcp"));
});

test("read-only diagnostic falls back to cloud with Bearer auth when no local client", async () => {
  const msg = await conn.callTool("get_game_info", {});
  const text = conn.resultText(msg);
  assert.match(text, /cloud/);
  assert.match(text, /get_game_info/);

  const listCall = cloudCalls.find((c) => c.method === "tools/list");
  assert.equal(listCall?.authorization, "Bearer test-key-123");
  const toolCall = cloudCalls.find((c) => c.method === "tools/call");
  assert.equal(toolCall?.params?.name, "get_game_info");
});

test("execute_script is never forwarded to the cloud", async () => {
  const beforeCount = cloudCalls.filter((c) => c.method === "tools/call").length;
  const msg = await conn.callTool("execute_script", { code: "print(1)" });
  assert.match(JSON.stringify(msg), /bridge is disabled/);
  const afterCount = cloudCalls.filter((c) => c.method === "tools/call").length;
  assert.equal(afterCount, beforeCount);
});
