#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_RESULTS = 100;
const IGNORED_DIRS = new Set([
  ".git", "node_modules", ".next", ".vercel", "dist", "build",
  "coverage", ".venv", "venv", "__pycache__"
]);
const SENSITIVE_NAMES = new Set([
  ".env", ".env.local", ".env.production", ".npmrc", ".pypirc",
  "id_rsa", "id_ed25519", "credentials", "secrets.json"
]);

const root = await fs.realpath(
  path.resolve(process.env.PRIMEZ_PROJECT_ROOT || process.cwd())
);

function insideRoot(candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}

function safeRelative(input) {
  if (typeof input !== "string" || input.includes("\\0")) {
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
  return parts.some((part) => SENSITIVE_NAMES.has(part) || part.startsWith(".env."));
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

const server = new McpServer({
  name: "primez-mcp-local-connector",
  version: "0.1.0"
});

server.registerTool(
  "project_info",
  {
    title: "Project information",
    description: "Returns the authorized project root and basic project metadata.",
    inputSchema: z.object({})
  },
  async () => {
    let packageName = null;
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
      packageName = typeof pkg.name === "string" ? pkg.name : null;
    } catch {}
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          root,
          packageName,
          nodeVersion: process.version,
          access: "read-only"
        }, null, 2)
      }]
    };
  }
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
    return { content: [{ type: "text", text: results.join("\n") || "No eligible files found." }] };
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
    const target = safeRelative(relativePath);
    const real = await fs.realpath(target);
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
  async ({ query, path: relativePath, maxResults }) => {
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
    return { content: [{ type: "text", text: matches.join("\n") || "No matches found." }] };
  }
);

await serveStdio(() => server);
