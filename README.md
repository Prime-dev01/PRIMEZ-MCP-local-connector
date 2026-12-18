# PRIMEz MCP Local Connector

A local MCP (Model Context Protocol) server over stdio with three layers:

1. **Workspace tools** — scoped file inspection plus safe writes, Luau
   templates and deep static analysis of an authorized project.
2. **Local Roblox bridge** — an optional loopback HTTP bridge for a Roblox
   client running in your executor (register / long-poll / respond), giving
   local execution and inspection without the cloud.
3. **PRIMEz cloud fallback** — the read-only diagnostic tools dispatch
   local-first and fall back to the PRIMEz cloud (`/mcp` on PRIMEz Guard)
   when no local Roblox client is connected and a key is configured.

This is an original minimal implementation aligned with the PRIMEz hub MCP
(same env names, tool names, Bearer auth, and read-only remote allowlist as
`PRIMEZ-HUB`'s stdio adapter). The bridge *pattern* (register → poll →
respond, 10 s poll / 15 s default tool timeout, port 16384) is adapted from
[roblox-executor-mcp](https://gitlab.com/upio/roblox-executor-mcp) (MIT);
no bulk source was copied — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Deliberately not included: dashboard, installer, Rust adapter, shared-core
machinery, decompiler pipeline, semantic search, OS screenshots, remote-spy
(Cobalt), and WebSocket transport.

## Requirements

- Node.js 20 or newer
- An MCP-compatible desktop or CLI agent
- For bridge tools: a Roblox executor exposing `request` and `loadstring`
  (and `getscripts()`/`getsources()` only for the script-source tools)

## Run from a checkout

```bash
npm install
PRIMEZ_PROJECT_ROOT="/absolute/path/to/your/project" npm start
```

If `PRIMEZ_PROJECT_ROOT` is omitted, `PRIMEZ_WORKSPACE` is honored next
(same name the PRIMEz hub adapter uses), then the current working directory.

## Use through npx

After the package is published to npm (not published yet):

```bash
npx -y primez-mcp-local-connector
```

## MCP client configuration

```json
{
  "mcpServers": {
    "primez": {
      "command": "npx",
      "args": ["-y", "primez-mcp-local-connector"],
      "env": {
        "PRIMEZ_PROJECT_ROOT": "/absolute/path/to/your/project",
        "PRIMEZ_BRIDGE_PORT": "16384",
        "PRIMEZ_MCP_KEY": "PZ_live_YOUR_KEY"
      }
    }
  }
}
```

Restart the agent after saving its configuration.

## One-prompt setup for AI agents

Paste this into any AI assistant (Claude Code, Cursor, OpenCode…) — it is
self-contained, everything needed is in the prompt:

```text
Set up and run the PRIMEz MCP local connector now — don't just explain, do each step:
1) git clone https://github.com/Prime-dev01/PRIMEZ-MCP-local-connector.git
2) cd PRIMEZ-MCP-local-connector && npm install
3) Run the server in a terminal and KEEP it open: npm start
   (bridge listens on http://127.0.0.1:16384 — if the port is busy, set PRIMEZ_BRIDGE_PORT=16385)
4) Add this MCP server config to my AI app, then restart/reload MCP servers:
{ "mcpServers": { "primez": { "command": "node", "args": ["<CLONED_PATH>/PRIMEZ-MCP-local-connector/src/index.js"], "env": { "PRIMEZ_PROJECT_ROOT": "<MY_PROJECT_FOLDER>" } } } }
5) Call bridge_status — confirm the bridge is listening (0 clients is OK for now).
6) Wait for me to say "done". I will execute this in my executor/cheat:
local req = (syn and syn.request) or request or http_request
local res = req({ Url = "http://127.0.0.1:16384/script.luau", Method = "GET" })
loadstring(res.Body or res.body)()
7) After my "done", call bridge_status again, confirm my Roblox client is connected, then run get_game_info and get_local_player and summarize the results.
Rules: local mode only — do not ask for any cloud key. If bridge_status shows 0 clients, remind me the npm start terminal from step 3 must stay open.
```

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PRIMEZ_PROJECT_ROOT` | cwd | Workspace root for file tools (alias: `PRIMEZ_WORKSPACE`) |
| `PRIMEZ_BRIDGE_PORT` | `16384` | Local Roblox bridge port; `0`/`off` disables it |
| `PRIMEZ_BRIDGE_HOST` | `127.0.0.1` | Bridge bind address — keep loopback unless you understand the risk |
| `PRIMEZ_BRIDGE_TOKEN` | _(unset)_ | If set, bridge requests need header `x-primez-token` |
| `PRIMEZ_MCP_URL` | `https://primez-guard.up.railway.app/mcp` | PRIMEz cloud MCP endpoint (HTTPS; HTTP only for localhost; must end in `/mcp`) |
| `PRIMEZ_MCP_KEY` | _(unset)_ | `PZ_live_…` developer key (Bearer) enabling cloud fallback. Never commit it |

## Tools

**Workspace (local files):**
`project_info` / `project_overview` (alias), `list_project_files`,
`read_project_file`, `search_project_text` / `search_project_files` (alias),
`luau_check` (static syntax/pitfall check), `analyze_script` (deep static
analysis: crash pitfalls, concat-in-loop, undisconnected connections,
loadstring risk, globals, services, code stats — nothing is executed),
`write_project_file` (create/overwrite, 256 KB cap, extension allowlist,
sensitive paths and symlink escapes rejected), `create_script_template`
(module / local_script / server_script / spec scaffolds), `recent_changes`
(recently modified files plus git status/log when available).

**Bridge management:**
`bridge_status` (listener, connected clients with IDs, cloud state),
`set_active_client` (default client for calls that omit `clientId`).

**Shared diagnostics (local bridge first → PRIMEz cloud fallback):**
`get_game_info`, `get_local_player`, `explore_tree`, `get_properties`,
`find_instances` (`class`/`name`/`selector` with `class=`/`name=`/
`name_regex=`/`under=`, `path`, `max_results`), `get_players`,
`get_performance_stats`.
These mirror the PRIMEz hub's remote allowlist exactly. An explicit
`clientId` targets a local client only and never silently falls back to
the cloud or another client.

**Local bridge only (never forwarded to the cloud):**
`execute_script`, `get_data_by_code`, `list_scripts`,
`search_script_source`, `get_script_source` (truncated at 64 KiB).

## Connect Roblox locally

Start the connector (bridge on by default), then in your executor:

```lua
while not getgenv().PRIMEZ_MCP_Loaded do
    local bridgeUrl = getgenv().BridgeURL or "127.0.0.1:16384"
    pcall(function() loadstring(game:HttpGet("http://" .. bridgeUrl .. "/script.luau"))() end)
    task.wait(0.5)
end
```

Optional, set before the loader:

```lua
getgenv().BridgeURL = "127.0.0.1:16384"   -- default
getgenv().PRIMEZ_MCP_TOKEN = "..."        -- only if PRIMEZ_BRIDGE_TOKEN is set on the connector
```

Then call `bridge_status` to see the client ID, and optionally
`set_active_client`. Multiple clients can connect; pass `clientId` per call
to target one.

## Security model

- Workspace reads are capped at 256 KiB; listing/search at 100 entries
  (truncation is reported in the result text). `write_project_file` and
  `create_script_template` are write-scoped to the workspace: 256 KB cap,
  extension allowlist, path traversal and symlink escapes are blocked;
  sensitive filenames (`.env*`, `*secret*`, `*token*`, `*.pem`, `*.key`,
  `id_rsa`, …) are blocked — note this also blocks innocent files with
  those substrings. No shell access, no arbitrary file types.
- The bridge binds **loopback by default** with an optional shared token
  and a 1 MiB body limit. It has **no authentication unless
  `PRIMEZ_BRIDGE_TOKEN` is set — never expose it beyond your machine**
  (no port forwarding / public binds without a token and a tunnel/VPN).
- `execute_script` / `get_data_by_code` run **arbitrary Luau in the Roblox
  client by design**. Only use with AI clients/prompts you trust.
- Cloud fallback sends only the inspection allowlist, with the key as a
  Bearer header (never in the URL). The full cloud tier (execution and
  in-game mutations) requires `PRIMEZ_MCP_REMOTE_FULL=1`; without it,
  mutation tools are neither registered nor forwarded.
- Only point this at projects/clients you own or are authorized to inspect.

## Development

```bash
npm test    # node:test: workspace tools, bridge protocol, cloud fallback, local dispatch
npm run check
```

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
