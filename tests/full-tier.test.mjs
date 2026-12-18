import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnConnector } from "./helpers.mjs";

let fixture;
let conn;

before(async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), "primez-full-tier-"));
  conn = spawnConnector({ PRIMEZ_PROJECT_ROOT: fixture, PRIMEZ_MCP_REMOTE_FULL: "1" });
  await conn.initialize();
});

after(async () => {
  conn.close();
  await fs.rm(fixture, { recursive: true, force: true });
});

test("PRIMEZ_MCP_REMOTE_FULL=1 advertises the full cloud tier", async () => {
  const listed = await conn.request("tools/list", {});
  const names = (listed.result?.tools ?? []).map((t) => t.name);
  for (const expected of ["fire_remote", "invoke_remote", "set_property", "destroy_instance", "start_http_spy", "press_gui_button"]) {
    assert.ok(names.includes(expected), `missing full-tier tool ${expected}; got ${names.join(",")}`);
  }
});

test("full-tier cloud tool explains the missing PRIMEZ_MCP_KEY", async () => {
  const msg = await conn.callTool("fire_remote", {});
  assert.match(JSON.stringify(msg), /PRIMEZ_MCP_KEY/);
});
