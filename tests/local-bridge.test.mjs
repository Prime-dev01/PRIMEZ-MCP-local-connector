import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnConnector } from "./helpers.mjs";

let conn;
let base;
let stopped = false;
let clientId = null;
const received = [];

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function fakeClientLoop() {
  const reg = await fetch(base + "/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "Tester", userId: 7, placeId: 999, placeName: "LocalPlace", jobId: "job-local" }),
  });
  ({ clientId } = await reg.json());
  while (!stopped) {
    let res;
    try {
      res = await fetch(`${base}/poll?clientId=${clientId}`, { signal: AbortSignal.timeout(5_000) });
    } catch {
      continue;
    }
    if (res.status === 204) continue;
    if (res.status !== 200) {
      await new Promise((r) => setTimeout(r, 50));
      continue;
    }
    for (const cmd of await res.json()) {
      received.push(cmd);
      await fetch(base + "/respond", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: cmd.id,
          success: true,
          output: JSON.stringify({ echoType: cmd.type, local: true }),
        }),
      });
    }
  }
}

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "primez-local-bridge-test-"));
  conn = spawnConnector({
    PRIMEZ_PROJECT_ROOT: fixture,
    PRIMEZ_BRIDGE_PORT: String(port),
  });
  await conn.initialize();
  // Wait until the in-process bridge is listening, then connect the fake client.
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(base + "/healthz");
      if (res.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  void fakeClientLoop();
  for (let i = 0; i < 100 && !clientId; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
});

after(() => {
  stopped = true;
  conn.close();
});

test("GET /script.luau serves the in-game bridge loader", async () => {
  const res = await fetch(base + "/script.luau");
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /PRIMEz MCP/);
  assert.match(text, /register/);
  assert.match(text, /poll\?clientId=/);
});

test("bridge_status lists the connected local client", async () => {
  const msg = await conn.callTool("bridge_status", {});
  const text = conn.resultText(msg);
  assert.match(text, /"enabled": true/);
  assert.ok(clientId && text.includes(clientId));
});

test("get_game_info dispatches to the local bridge first", async () => {
  const msg = await conn.callTool("get_game_info", {});
  const text = conn.resultText(msg);
  assert.match(text, /local-bridge/);
  assert.match(text, /get-game-info/);
  assert.ok(received.some((c) => c.type === "get-game-info"));
});

test("execute_script reaches the local client as an execute call", async () => {
  const msg = await conn.callTool("execute_script", { code: "print('hi')" });
  const text = conn.resultText(msg);
  assert.match(text, /"echoType": "execute"/);
  const cmd = received.find((c) => c.type === "execute");
  assert.ok(cmd, "bridge should receive an execute command");
  assert.equal(cmd.code, "print('hi')");
});
