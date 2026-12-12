# PRIMEz MCP Local Connector

A local, read-only Model Context Protocol (MCP) server for AI agents that support MCP over stdio. It gives an agent scoped access to an authorized development project without requiring access to the private PRIMEz-HUB repository.

## Requirements

- Node.js 20 or newer
- An MCP-compatible desktop or CLI agent

## Run from a checkout

```bash
npm install
PRIMEZ_PROJECT_ROOT="/absolute/path/to/your/project" npm start
```

If `PRIMEZ_PROJECT_ROOT` is omitted, the current working directory is used as the project root.

## Use through npx

After the package is published to npm:

```bash
npx -y primez-mcp-local-connector
```

Set `PRIMEZ_PROJECT_ROOT` in the agent's MCP server environment to the project directory the agent is allowed to inspect.

## MCP client configuration

The exact config key varies by client. A common stdio configuration is:

```json
{
  "mcpServers": {
    "primez": {
      "command": "npx",
      "args": ["-y", "primez-mcp-local-connector"],
      "env": {
        "PRIMEZ_PROJECT_ROOT": "/absolute/path/to/your/project"
      }
    }
  }
}
```

Restart the agent after saving its configuration. The agent should then discover the PRIMEz tools.

## Included tools

- `project_info` — basic project metadata.
- `list_project_files` — lists eligible project files.
- `read_project_file` — reads a text file within the project root.
- `search_project_text` — literal text search within eligible files.

## Security model

- Read-only: no file writes, shell execution, arbitrary code execution, or network proxying.
- Path traversal and symlink escapes are blocked.
- Common dependency/build folders are excluded.
- Environment files and common credential filenames are blocked.
- Individual file reads are limited to 256 KiB.
- File listing/search is capped to 100 results.
- The connector does not contain or request a PRIMEz secret key.

Only point it at projects you own or are authorized to inspect. Review tool calls in your AI client before approving them.

## Development

```bash
npm run check
```

## License

MIT. See [LICENSE](LICENSE).
