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

test("workspace write/analyze tools are advertised, full tier is not", async () => {
  const listed = await conn.request("tools/list", {});
  const names = (listed.result?.tools ?? []).map((t) => t.name);
  for (const expected of ["analyze_script", "write_project_file", "create_script_template", "recent_changes", "list_remotes", "read_console"]) {
    assert.ok(names.includes(expected), `missing tool ${expected}; got ${names.join(",")}`);
  }
  assert.ok(!names.includes("fire_remote"), "full-tier tools must stay hidden without PRIMEZ_MCP_REMOTE_FULL=1");
});

test("analyze_script flags tight loops and reports stats", async () => {
  const msg = await conn.callTool("analyze_script", {
    code: "while true do\n\tprint('spin')\nend\n",
  });
  const text = conn.resultText(msg);
  assert.match(text, /"ok": true/);
  assert.match(text, /tight-loop/);
  assert.match(text, /"loopCount": 1/);
});

test("write_project_file creates, refuses overwrite, blocks sensitive and exotic paths", async () => {
  const created = await conn.callTool("write_project_file", { path: "src/new/coins.luau", content: "return 42\n" });
  assert.match(conn.resultText(created), /"created": true/);
  const written = await fs.readFile(path.join(fixture, "src", "new", "coins.luau"), "utf8");
  assert.equal(written, "return 42\n");

  const clash = await conn.callTool("write_project_file", { path: "src/new/coins.luau", content: "x" });
  assert.match(JSON.stringify(clash), /overwrite=true/);
  const forced = await conn.callTool("write_project_file", { path: "src/new/coins.luau", content: "return 43\n", overwrite: true });
  assert.match(conn.resultText(forced), /"overwritten": true/);

  for (const bad of [".env", "secrets.json", "evil.exe"]) {
    const msg = await conn.callTool("write_project_file", { path: bad, content: "x" });
    const text = JSON.stringify(msg).toLowerCase();
    assert.ok(/sensitive|not available/.test(text), `${bad} should be rejected; got ${text}`);
  }

  const traversal = await conn.callTool("write_project_file", { path: "../escape.txt", content: "x" });
  assert.match(JSON.stringify(traversal), /outside the authorized project directory/);
});

test("create_script_template scaffolds a module with the right extension", async () => {
  const msg = await conn.callTool("create_script_template", { kind: "module", path: "src/Points" });
  assert.match(conn.resultText(msg), /"created": true/);
  const written = await fs.readFile(path.join(fixture, "src", "Points.luau"), "utf8");
  assert.match(written, /--!strict/);
  assert.match(written, /return Module/);
  const unknown = await conn.callTool("create_script_template", { kind: "nope", path: "src/x" });
  assert.match(JSON.stringify(unknown), /Invalid option/);
});

test("recent_changes lists the fixture files", async () => {
  const msg = await conn.callTool("recent_changes", {});
  const text = conn.resultText(msg);
  assert.match(text, /"windowHours": 24/);
  assert.match(text, /sample\.js/);
});
