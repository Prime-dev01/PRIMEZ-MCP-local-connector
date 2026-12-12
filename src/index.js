#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { BridgeHub, createBridgeServer } from "./bridge-server.js";

const VERSION = "0.2.0";
const MAX_FILE_BYTES = 256 * 1024;
const MAX_RESULTS = 100;
const MAX_SCRIPT_SOURCE_CHARS = 64 * 1024;
const IGNORED_DIRS = new Set([
  ".git", "node_modules", ".next", ".vercel", "dist", "build",
  "coverage", ".venv", "venv", "__pycache__"
]);
const SENSITIVE_NAMES = new Set([
  ".env", ".env.local", ".env.production", ".npmrc", ".pypirc",
  "id_rsa", "id_ed25519", "credentials", "secrets.json"
]);
// Broader name-based blocklist (aligned with the PRIMEz hub stdio adapter):
// catches *.pem/*.key/token/secret-style files the exact-name set misses.
const SENSITIVE_PATTERN =
  /(^\.env($|\.)|secret|credential|token|private.?key|id_rsa|id_ed25519|auth.?secret|service.?account|\.pem$|\.p12$|\.pfx$|\.key$|env[_-]?export)/i;

const root = await fs.realpath(
  // PRIMEZ_WORKSPACE is the name the PRIMEz hub stdio adapter uses; accept both.
  path.resolve(process.env.PRIMEZ_PROJECT_ROOT || process.env.PRIMEZ_WORKSPACE || process.cwd())
);

function insideRoot(candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}

function safeRelative(input) {
  if (typeof input !== "string" || input.includes("\0")) {
    throw new Error("Invalid path.");
  }
  const resolved = path.resolve(root, input || ".");
  if (!insideRoot(resolved)) throw new Error("Path is outside the authorized project directory.");
  return resolved;
}

async function safeDirectory(input) {
  const candidate = safeRelative(input);
  const real = await fs.realpath(candidate);
  if (!insideRoot(real)) throw new Error("Resolved directory is outside the authorized project directory.");
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) throw new Error("The requested path is not a directory.");
  return real;
}

function isSensitive(filePath) {
  const parts = path.relative(root, filePath).split(path.sep);
  return parts.some(
    (part) => SENSITIVE_NAMES.has(part) || part.startsWith(".env.") || SENSITIVE_PATTERN.test(part),
  );
}

async function walk(dir, results, maxDepth, depth = 0) {
  if (depth > maxDepth || results.length >= MAX_RESULTS) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (results.length >= MAX_RESULTS) break;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".git")) {
        await walk(path.join(dir, entry.name), results, maxDepth, depth + 1);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    if (!isSensitive(full)) results.push(path.relative(root, full));
  }
}

// ---------- Roblox executor bridge (optional, loopback HTTP polling) ----------
// Adapted from roblox-executor-mcp (MIT, Copyright 2026 upio), HTTP transport
// only: no dashboard, installer, Rust adapter, or decompiler pipeline.
// PRIMEZ_BRIDGE_PORT: 1-65535 to enable (default 16384), 0/off to disable.
// PRIMEZ_BRIDGE_HOST: bind address (default 127.0.0.1; never expose publicly).
// PRIMEZ_BRIDGE_TOKEN: if set, bridge requests need header x-primez-token.

function parseBridgePort(value) {
  if (value === undefined) return 16384;
  const normalized = String(value).trim().toLowerCase();
  if (["0", "off", "false", "none", ""].includes(normalized)) return 0;
  const port = Number(normalized);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  console.error(`[primez-mcp] Invalid PRIMEZ_BRIDGE_PORT "${value}", using 16384.`);
  return 16384;
}

const bridgePort = parseBridgePort(process.env.PRIMEZ_BRIDGE_PORT);
const bridgeHost = process.env.PRIMEZ_BRIDGE_HOST || "127.0.0.1";
const bridgeToken = process.env.PRIMEZ_BRIDGE_TOKEN || null;
const bridgeState = {
  enabled: bridgePort !== 0,
  hub: null,
  bindError: null,
};

if (bridgeState.enabled) {
  const hub = new BridgeHub();
  bridgeState.hub = hub;
  const bridgeScript = await fs.readFile(new URL("./bridge.luau", import.meta.url), "utf8");
  const httpServer = createBridgeServer(hub, { token: bridgeToken, bridgeScript });
  httpServer.on("error", (err) => {
    bridgeState.bindError = err instanceof Error ? err.message : String(err);
    console.error(
      `[primez-mcp] Roblox bridge could not listen on ${bridgeHost}:${bridgePort} (${bridgeState.bindError}). ` +
      "Local file tools still work; bridge tools will report the bind error. " +
      "Another connector instance may already be running.",
    );
  });
  httpServer.listen(bridgePort, bridgeHost, () => {
    console.error(
      `[primez-mcp] Roblox bridge listening on http://${bridgeHost}:${bridgePort} ` +
      `(loader: http://${bridgeHost}:${bridgePort}/script.luau)`,
    );
  });
}

function requireHub() {
  if (!bridgeState.enabled) {
    throw new Error(
      "The Roblox bridge is disabled. Restart the connector with PRIMEZ_BRIDGE_PORT set to a port (default 16384), e.g. PRIMEZ_BRIDGE_PORT=16384.",
    );
  }
  if (bridgeState.bindError) {
    throw new Error(
      `The Roblox bridge failed to start on ${bridgeHost}:${bridgePort}: ${bridgeState.bindError}`,
    );
  }
  return bridgeState.hub;
}

function parseBridgeOutput(output) {
  try {
    return JSON.parse(output);
  } catch {
    return { output };
  }
}

async function callBridge(type, args, clientId, timeoutSeconds) {
  const hub = requireHub();
  const timeoutMs = timeoutSeconds ? timeoutSeconds * 1000 : undefined;
  const output = await hub.call(clientId, type, args, timeoutMs);
  return parseBridgeOutput(output);
}

// ---------- PRIMEz cloud fallback (same protocol as the hub stdio adapter) ----------
// Read-only diagnostics are dispatched local-first; when no local Roblox
// client is connected they fall back to the PRIMEz cloud (Guard) /mcp
// endpoint. Mutating/execution tools are never forwarded to the cloud here.
const DEFAULT_CLOUD_URL = "https://primez-guard.up.railway.app/mcp";
const REMOTE_ALLOWLIST = new Set([
  "get_game_info",
  "get_local_player",
  "explore_tree",
  "get_properties",
  "find_instances",
  "get_players",
  "get_performance_stats",
]);

function normalizeRemoteUrl(value) {
  let url;
  try {
    url = new URL(String(value || DEFAULT_CLOUD_URL).trim());
  } catch {
    throw new Error("PRIMEZ_MCP_URL must be a valid URL.");
  }
  const localHttp = url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !localHttp) {
    throw new Error("PRIMEZ_MCP_URL must use HTTPS (HTTP is allowed only for localhost).");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("PRIMEZ_MCP_URL must not include credentials, query parameters or a fragment.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/mcp")) {
    throw new Error("PRIMEZ_MCP_URL must point to the PRIMEz /mcp endpoint.");
  }
  return url.toString();
}

function createCloudClient() {
  const key = process.env.PRIMEZ_MCP_KEY;
  if (!key) return null;
  let url;
  try {
    url = normalizeRemoteUrl(process.env.PRIMEZ_MCP_URL || DEFAULT_CLOUD_URL);
  } catch (error) {
    console.error(`[primez-mcp] Cloud fallback disabled: ${error instanceof Error ? error.message : error}`);
    return null;
  }
  if (typeof fetch !== "function") {
    console.error("[primez-mcp] Cloud fallback disabled: Node.js 18 or newer is required for built-in fetch.");
    return null;
  }
  let nextId = 0;
  let cachedTools = null;

  async function request(method, params = {}) {
    const id = ++nextId;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: "Bearer " + String(key),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.text();
    if (!response.ok) throw new Error("Remote PRIMEz MCP returned HTTP " + response.status + ".");
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("Remote PRIMEz MCP returned invalid JSON.");
    }
    if (payload.error) throw new Error(payload.error.message || "Remote PRIMEz MCP request failed.");
    return payload.result;
  }

  return {
    url,
    async listTools() {
      if (!cachedTools) {
        const result = await request("tools/list");
        cachedTools = Array.isArray(result && result.tools)
          ? result.tools.filter((tool) => tool && REMOTE_ALLOWLIST.has(tool.name))
          : [];
      }
      return cachedTools;
    },
    async callTool(name, args) {
      if (!REMOTE_ALLOWLIST.has(name)) throw new Error("This remote tool is not exposed by the PRIMEz local connector.");
      const allowed = await this.listTools();
      if (!allowed.some((tool) => tool.name === name)) throw new Error("The connected PRIMEz server does not advertise this tool.");
      return request("tools/call", { name, arguments: args && typeof args === "object" ? args : {} });
    },
  };
}

const cloudClient = createCloudClient();

// Local-first dispatch for allowlisted read-only diagnostics, cloud fallback
// when no local client is connected. An explicit clientId never falls back.
async function dispatchShared(mcpName, localType, localArgs, cloudArgs, { clientId, timeoutSeconds } = {}) {
  const hub = bridgeState.enabled && !bridgeState.bindError ? bridgeState.hub : null;
  const clients = hub ? hub.listClients() : [];
  const localEligible = Boolean(hub) && (clientId
    ? clients.some((c) => c.clientId === clientId)
    : clients.length > 0);
  if (localEligible) {
    const result = await callBridge(localType, localArgs, clientId, timeoutSeconds);
    return { source: "local-bridge", tool: mcpName, result };
  }
  if (clientId && hub) {
    throw new Error(
      `Roblox client "${clientId}" is not connected to the local bridge. ` +
      "Cloud fallback is not used when clientId is specified explicitly; call bridge_status to list clients.",
    );
  }
  if (cloudClient) {
    return cloudClient.callTool(mcpName, cloudArgs);
  }
  throw new Error(
    "No Roblox client is connected to the local bridge and PRIMEz cloud fallback is not configured. " +
    "Either load the bridge loader (see bridge_status) in your executor, or set PRIMEZ_MCP_KEY " +
    "(optionally PRIMEZ_MCP_URL, default https://primez-guard.up.railway.app/mcp) for cloud mode.",
  );
}

function textResult(value) {
  return {
    content: [{
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
    }],
  };
}

const clientIdSchema = z.string().min(1).optional()
  .describe("Connected Roblox client ID from bridge_status. Omit for the active/only client.");
const timeoutSchema = z.number().int().min(1).max(120).default(15)
  .describe("Seconds to wait for the Roblox client before timing out.");

// ---------- MCP server ----------

const server = new McpServer({
  name: "primez-mcp-local-connector",
  version: VERSION
});

async function projectOverview() {
  let packageName = null;
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    packageName = typeof pkg.name === "string" ? pkg.name : null;
  } catch {}
  return {
    root,
    workspace: root,
    packageName,
    nodeVersion: process.version,
    access: "read-only",
  };
}

server.registerTool(
  "project_info",
  {
    title: "Project information",
    description: "Returns the authorized project root and basic project metadata.",
    inputSchema: z.object({})
  },
  async () => textResult(await projectOverview())
);

// Hub-similar alias: the PRIMEz hub stdio adapter calls this project_overview.
server.registerTool(
  "project_overview",
  {
    title: "Project overview",
    description: "Returns the authorized workspace root and basic project metadata (alias of project_info).",
    inputSchema: z.object({})
  },
  async () => textResult(await projectOverview())
);

server.registerTool(
  "list_project_files",
  {
    title: "List project files",
    description: "Lists non-sensitive files inside the authorized project directory. Ignores dependency, build, and VCS folders.",
    inputSchema: {
      path: z.string().default(".").describe("Project-relative directory."),
      maxDepth: z.number().int().min(0).max(8).default(4)
    }
  },
  async ({ path: relativePath, maxDepth }) => {
    const target = await safeDirectory(relativePath);
    const results = [];
    await walk(target, results, maxDepth);
    let text = results.join("\n") || "No eligible files found.";
    if (results.length >= MAX_RESULTS) {
      text += "\n[truncated: listing capped at 100 files; narrow the path to see more]";
    }
    return { content: [{ type: "text", text }] };
  }
);

server.registerTool(
  "read_project_file",
  {
    title: "Read project file",
    description: "Reads a text file within the authorized project. Sensitive files and files over 256 KiB are blocked.",
    inputSchema: {
      path: z.string().min(1).describe("Project-relative file path.")
    }
  },
  async ({ path: relativePath }) => {
    const resolved = safeRelative(relativePath);
    // Block sensitive names before touching the filesystem, so existence of
    // e.g. .env is not leaked via a different error.
    if (isSensitive(resolved)) throw new Error("Reading sensitive files is blocked.");
    const real = await fs.realpath(resolved);
    if (!insideRoot(real)) throw new Error("Resolved file is outside the authorized project directory.");
    if (isSensitive(real)) throw new Error("Reading sensitive files is blocked.");
    const stat = await fs.stat(real);
    if (!stat.isFile()) throw new Error("The requested path is not a file.");
    if (stat.size > MAX_FILE_BYTES) throw new Error("File exceeds the 256 KiB read limit.");
    const data = await fs.readFile(real);
    if (data.includes(0)) throw new Error("Binary files are not supported.");
    return { content: [{ type: "text", text: data.toString("utf8") }] };
  }
);

async function searchProjectText({ query, path: relativePath = ".", maxResults = 30 }) {
  const target = await safeDirectory(relativePath);
  const files = [];
  await walk(target, files, 8);
  const matches = [];
  const needle = query.toLocaleLowerCase();
  for (const relative of files) {
    if (matches.length >= maxResults) break;
    const full = safeRelative(relative);
    try {
      const info = await fs.stat(full);
      if (info.size > MAX_FILE_BYTES) continue;
      const buffer = await fs.readFile(full);
      if (buffer.includes(0)) continue;
      const lines = buffer.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
        if (lines[i].toLocaleLowerCase().includes(needle)) {
          matches.push(`${relative}:${i + 1}: ${lines[i].slice(0, 500)}`);
        }
      }
    } catch {}
  }
  let text = matches.join("\n") || "No matches found.";
  if (files.length >= MAX_RESULTS) {
    text += "\n[truncated: only the first 100 walked files were searched; narrow the path]";
  } else if (matches.length >= maxResults) {
    text += "\n[truncated: result cap reached]";
  }
  return text;
}

server.registerTool(
  "search_project_text",
  {
    title: "Search project text",
    description: "Searches eligible text files for a literal case-insensitive string. Does not inspect secrets or dependency folders.",
    inputSchema: {
      query: z.string().min(1).max(200),
      path: z.string().default("."),
      maxResults: z.number().int().min(1).max(100).default(30)
    }
  },
  async (args) => textResult(await searchProjectText(args))
);

// Hub-similar alias: the PRIMEz hub stdio adapter calls this search_project_files.
server.registerTool(
  "search_project_files",
  {
    title: "Search project files",
    description: "Searches eligible project files for literal text (alias of search_project_text, hub-style max_results argument).",
    inputSchema: {
      query: z.string().min(1).max(200),
      path: z.string().default("."),
      max_results: z.number().int().min(1).max(100).optional()
    }
  },
  async ({ query, path: relativePath, max_results }) =>
    textResult(await searchProjectText({ query, path: relativePath, maxResults: max_results ?? 30 }))
);

// Static Luau check, mirroring the hub stdio adapter's luau_check.
// Nothing is executed. Lua 5.1 grammar via luaparse: Luau-specific syntax
// may be reported as advisory errors.
async function luauCheck(code) {
  const source = String(code || "");
  const base = { warnings: [], parserAvailable: false, note: "Static analysis only; code was not executed." };
  if (!source.trim()) return { ok: false, syntaxError: "Code is required.", ...base };
  if (source.length > 60_000) return { ok: false, syntaxError: "Code exceeds the 60,000 character limit.", ...base };
  let ok = true;
  let syntaxError = null;
  const warnings = [...base.warnings];
  try {
    const { default: luaparse } = await import("luaparse");
    base.parserAvailable = true;
    luaparse.parse(source, { luaVersion: "5.1" });
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND") {
      warnings.push("luaparse is not installed; syntax validation was skipped.");
    } else {
      ok = false;
      syntaxError = String((error && error.message) || error);
    }
  }
  if (/while\s+(true|1)\s+do/.test(source) && !/task\.wait|task\.defer|task\.sync|[^%.\w]wait\s*\(/i.test(source) && !/\bbreak\b/.test(source)) {
    warnings.push("Possible tight loop: add a yield such as task.wait() or a terminating condition.");
  }
  if (/\bwhile\s+true\b/.test(source) && !/\bpcall\b/.test(source) && /:Fire|:Invoke|Destroy|Remove/.test(source)) {
    warnings.push("A persistent loop contains operations that may fail; consider protected calls and explicit stop conditions.");
  }
  return {
    ok,
    syntaxError,
    warnings,
    parserAvailable: base.parserAvailable,
    note: "Static analysis only. PRIMEz MCP does not execute the supplied code. Luau-specific syntax may be reported as advisory by the Lua 5.1 parser.",
  };
}

server.registerTool(
  "luau_check",
  {
    title: "Check Luau syntax",
    description: "Statically check Luau/Lua syntax and common loop pitfalls. Nothing is executed.",
    inputSchema: {
      code: z.string().max(60_000).describe("Luau/Lua source code to analyze.")
    }
  },
  async ({ code }) => textResult(await luauCheck(code))
);

// ---------- Roblox bridge tools ----------

server.registerTool(
  "bridge_status",
  {
    title: "Roblox bridge status",
    description: "Reports whether the Roblox executor bridge is enabled/listening and which Roblox clients are connected (with IDs for clientId targeting).",
    inputSchema: z.object({})
  },
  async () => {
    const cloud = cloudClient
      ? { configured: true, url: cloudClient.url }
      : { configured: false, note: "Set PRIMEZ_MCP_KEY (optionally PRIMEZ_MCP_URL) to enable PRIMEz cloud fallback for read-only diagnostics." };
    if (!bridgeState.enabled) {
      return textResult({ enabled: false, reason: "PRIMEZ_BRIDGE_PORT disables the bridge (0/off).", cloud });
    }
    return textResult({
      enabled: true,
      host: bridgeHost,
      port: bridgePort,
      bindError: bridgeState.bindError,
      tokenRequired: Boolean(bridgeToken),
      loaderUrl: `http://${bridgeHost}:${bridgePort}/script.luau`,
      clients: bridgeState.hub ? bridgeState.hub.listClients() : [],
      cloud,
    });
  }
);

server.registerTool(
  "set_active_client",
  {
    title: "Set active Roblox client",
    description: "Sets the default Roblox client for calls that omit clientId. Errors instead of silently switching if the client is not connected.",
    inputSchema: {
      clientId: z.string().min(1).describe("Client ID from bridge_status.")
    }
  },
  async ({ clientId }) => {
    const hub = requireHub();
    return textResult({ activeClientId: hub.setActiveClient(clientId) });
  }
);

// Local-bridge-only tools (never forwarded to the cloud):
// execute_script, get_data_by_code, list_scripts, search_script_source,
// get_script_source. The shared read-only diagnostics below dispatch
// local-first and fall back to the PRIMEz cloud when configured.

server.registerTool(
  "execute_script",
  {
    title: "Execute Lua in Roblox",
    description: "Executes Luau code in the connected Roblox client (via its executor) and returns return values plus captured print/warn output. Local bridge only, never sent to the cloud. Arbitrary code execution by design: only use with trusted agents/prompts.",
    inputSchema: {
      code: z.string().min(1).max(100_000).describe("Luau code to run in the client."),
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ code, clientId, timeoutSeconds }) => {
    return textResult(await callBridge("execute", { code }, clientId, timeoutSeconds));
  }
);

server.registerTool(
  "get_data_by_code",
  {
    title: "Get data by code",
    description: "Runs Luau code in the Roblox client and returns its first return value as JSON-safe data (Instances are returned as full paths).",
    inputSchema: {
      code: z.string().min(1).max(100_000).describe("Luau expression/statement returning a value."),
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ code, clientId, timeoutSeconds }) => {
    return textResult(await callBridge("get-data-by-code", { code }, clientId, timeoutSeconds));
  }
);

server.registerTool(
  "get_game_info",
  {
    title: "Get Roblox game info",
    description: "Returns placeId, gameId, place name, jobId, local player, and player count. Uses the local bridge when a Roblox client is connected, otherwise the PRIMEz cloud.",
    inputSchema: {
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ clientId, timeoutSeconds }) => {
    return textResult(await dispatchShared("get_game_info", "get-game-info", {}, {}, { clientId, timeoutSeconds }));
  }
);

server.registerTool(
  "get_local_player",
  {
    title: "Get Roblox local player",
    description: "Get the local player username, display name, user ID, account age, health and position. Local bridge first, PRIMEz cloud fallback.",
    inputSchema: {
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ clientId, timeoutSeconds }) => {
    return textResult(await dispatchShared("get_local_player", "get-local-player", {}, {}, { clientId, timeoutSeconds }));
  }
);

server.registerTool(
  "explore_tree",
  {
    title: "Explore Roblox instance tree",
    description: "Dump the instance tree under a path (DEX-style explorer) as structured JSON. Local bridge first, PRIMEz cloud fallback.",
    inputSchema: {
      path: z.string().max(1000).default("game").describe('Instance path such as "game", "game/Workspace" or "game/Players/LocalPlayer".'),
      depth: z.number().int().min(1).max(12).default(4),
      max_nodes: z.number().int().min(1).max(2000).default(500),
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ path: treePath, depth, max_nodes, clientId, timeoutSeconds }) => {
    const args = { path: treePath, depth, max_nodes };
    return textResult(await dispatchShared("explore_tree", "explore-tree", args, args, { clientId, timeoutSeconds }));
  }
);

server.registerTool(
  "get_properties",
  {
    title: "Get Roblox instance properties",
    description: "Read the properties of one instance (DEX-style properties panel). Local bridge first, PRIMEz cloud fallback.",
    inputSchema: {
      path: z.string().min(1).max(1000).describe('Instance path, e.g. "game/Workspace/Baseplate".'),
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ path: instancePath, clientId, timeoutSeconds }) => {
    const args = { path: instancePath };
    return textResult(await dispatchShared("get_properties", "get-properties", args, args, { clientId, timeoutSeconds }));
  }
);

server.registerTool(
  "get_players",
  {
    title: "List Roblox players",
    description: "Lists players in the Roblox client's server (name, display name, userId). Local bridge first, PRIMEz cloud fallback.",
    inputSchema: {
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ clientId, timeoutSeconds }) => {
    return textResult(await dispatchShared("get_players", "get-players", {}, {}, { clientId, timeoutSeconds }));
  }
);

server.registerTool(
  "get_performance_stats",
  {
    title: "Get Roblox performance stats",
    description: "Live client stats: FPS (sampled), network ping and memory usage where the executor exposes it. Local bridge first, PRIMEz cloud fallback.",
    inputSchema: {
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ clientId, timeoutSeconds }) => {
    return textResult(await dispatchShared("get_performance_stats", "get-performance-stats", {}, {}, { clientId, timeoutSeconds }));
  }
);

server.registerTool(
  "find_instances",
  {
    title: "Find Roblox instances",
    description: 'Search the DataModel for instances by class name and/or name substring, or with a selector string like "class=RemoteEvent, under=Workspace/MyFolder, name_regex=Chest%d+". Local bridge first, PRIMEz cloud fallback.',
    inputSchema: {
      class: z.string().max(200).optional().describe('Class name filter, e.g. "ModuleScript".'),
      name: z.string().max(500).optional().describe("Case-insensitive name substring filter."),
      selector: z.string().max(1000).optional().describe("Comma-separated filters: class=, name=, name_regex= (Lua pattern), under= (path the match must descend from). Overrides class/name when set."),
      path: z.string().max(1000).default("game").describe('Root path to search under (default "game").'),
      max_results: z.number().int().min(1).max(1000).default(200),
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ class: className, name, selector, path: rootPath, max_results, clientId, timeoutSeconds }) => {
    const args = {};
    if (className !== undefined) args.class = className;
    if (name !== undefined) args.name = name;
    if (selector !== undefined) args.selector = selector;
    args.path = rootPath;
    args.max_results = max_results;
    return textResult(await dispatchShared("find_instances", "search-instances", args, args, { clientId, timeoutSeconds }));
  }
);

server.registerTool(
  "list_scripts",
  {
    title: "List Roblox scripts",
    description: "Lists scripts the executor can see (full path and class) without fetching sources. Requires getscripts(). Local bridge only.",
    inputSchema: {
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ clientId, timeoutSeconds }) => {
    return textResult(await callBridge("list-scripts", {}, clientId, timeoutSeconds));
  }
);

server.registerTool(
  "search_script_source",
  {
    title: "Search Roblox script sources",
    description: "Searches decompiled script sources in the client for a literal string. Requires an executor exposing getscripts()/getsources(). Can be slow on large games. Local bridge only.",
    inputSchema: {
      query: z.string().min(1).max(500).describe("Literal text to search for in script sources."),
      limit: z.number().int().min(1).max(100).default(20),
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ query, limit, clientId, timeoutSeconds }) => {
    return textResult(await callBridge("search-script-source", { query, limit }, clientId, timeoutSeconds));
  }
);

server.registerTool(
  "get_script_source",
  {
    title: "Get Roblox script source",
    description: "Returns the decompiled source of a script matched by full path or instance Name. Requires getsources(). Source is truncated server-side at 64 KiB. Local bridge only.",
    inputSchema: {
      name: z.string().min(1).max(1000).describe("Full path (GetFullName) or instance Name of the script."),
      clientId: clientIdSchema,
      timeoutSeconds: timeoutSchema,
    }
  },
  async ({ name, clientId, timeoutSeconds }) => {
    const result = await callBridge("get-script-source", { name, path: name }, clientId, timeoutSeconds);
    if (result && typeof result.source === "string" && result.source.length > MAX_SCRIPT_SOURCE_CHARS) {
      result.source = result.source.slice(0, MAX_SCRIPT_SOURCE_CHARS);
      result.truncated = true;
    }
    return textResult(result);
  }
);

await serveStdio(() => server);
