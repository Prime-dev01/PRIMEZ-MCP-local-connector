# Third-party notices

## Bridge protocol pattern — roblox-executor-mcp (MIT)

The local Roblox bridge in this repository (register / long-poll / respond
over HTTP, client registry, pending-command queue, default timeouts) is an
original minimal adaptation of the protocol used by
[roblox-executor-mcp](https://gitlab.com/upio/roblox-executor-mcp).
No bulk source from that project (dashboard, installer, Rust adapter,
decompiler, semantic search, connector modules) is included here.

Copyright 2026 upio

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR OTHERWISE.

## Dependencies

- `@modelcontextprotocol/server` — MIT (Anthropic / MCP contributors)
- `zod` — MIT (Colin McDonnell)
- `luaparse` — MIT (Fletcher Thompson)

These are consumed as npm dependencies; their source is not vendored here.
