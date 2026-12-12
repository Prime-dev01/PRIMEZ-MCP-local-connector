import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnConnector } from "./helpers.mjs";

let fixture;
let conn;

before(async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), "primez-connector-test-"));
  await fs.writeFile(path.join(fixture, "package.json"), JSON.stringify({ name: "fixture-app" }));
  await fs.writeFile(path.join(fixture, "sample.js"), "const needle = 1;\n");
  await fs.writeFile(path.join(fixture, ".env"), "SECRET=1\n");
  await fs.writeFile(path.join(fixture, "mytoken.txt"), "tok\n");
  await fs.mkdir(path.join(fixture, "sub"));
  await fs.writeFile(path.join(fixture, "sub", "inner.lua"), "local x = 1\n");
  conn = spawnConnector({ PRIMEZ_PROJECT_ROOT: fixture });
  await conn.initialize();
});

after(async () => {
  conn.close();
  await fs.rm(fixture, { recursive: true, force: true });
});

test("initialize advertises the connector", async () => {
  const listed = await conn.request("tools/list", {});
  const names = (listed.result?.tools ?? []).map((t) => t.name);
  for (const expected of [
    "project_info",
    "project_overview",
    "list_project_files",
    "read_project_file",
    "search_project_text",
    "search_project_files",
    "luau_check",
    "bridge_status",
    "set_active_client",
    "execute_script",
    "get_data_by_code",
    "get_game_info",
    "get_local_player",
    "explore_tree",
    "get_properties",
    "find_instances",
    "get_players",
    "get_performance_stats",
    "list_scripts",
    "search_script_source",
    "get_script_source",
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}; got ${names.join(",")}`);
  }
});

test("project_overview reports the fixture root", async () => {
  const msg = await conn.callTool("project_overview", {});
  const text = conn.resultText(msg);
  assert.match(text, /fixture-app/);
  assert.ok(text.includes(fixture.replace(/\\/g, "\\\\").split("\\").pop()) || text.includes("fixture-app"));
});

test("read_project_file reads allowed files", async () => {
  const msg = await conn.callTool("read_project_file", { path: "sample.js" });
  assert.match(conn.resultText(msg), /needle/);
});

test("read_project_file blocks .env and token-named files as sensitive", async () => {
  for (const p of [".env", "mytoken.txt"]) {
    const msg = await conn.callTool("read_project_file", { path: p });
    assert.match(JSON.stringify(msg).toLowerCase(), /sensitive/, `${p} should be blocked as sensitive`);
  }
});

test("read_project_file blocks path traversal", async () => {
  const msg = await conn.callTool("read_project_file", { path: "../outside.txt" });
  assert.match(JSON.stringify(msg), /outside the authorized project directory/);
});

test("search_project_files alias finds text", async () => {
  const msg = await conn.callTool("search_project_files", { query: "needle" });
  assert.match(conn.resultText(msg), /sample\.js:1/);
});

test("luau_check passes valid code and flags invalid code", async () => {
  const good = await conn.callTool("luau_check", { code: "local x = 1\nprint(x)\n" });
  assert.match(conn.resultText(good), /"ok": true/);
  const bad = await conn.callTool("luau_check", { code: "local = =\n" });
  assert.match(conn.resultText(bad), /"ok": false/);
});

test("bridge disabled + no cloud key: status and diagnostics explain both options", async () => {
  const status = await conn.callTool("bridge_status", {});
  const statusText = conn.resultText(status);
  assert.match(statusText, /"enabled": false/);
  assert.match(statusText, /"configured": false/);

  const diag = await conn.callTool("get_game_info", {});
  const diagText = JSON.stringify(diag);
  assert.match(diagText, /No Roblox client is connected/);
  assert.match(diagText, /PRIMEZ_MCP_KEY/);
});

test("execute_script is local-only and refuses when the bridge is disabled", async () => {
  const msg = await conn.callTool("execute_script", { code: "print(1)" });
  assert.match(JSON.stringify(msg), /bridge is disabled/);
});
