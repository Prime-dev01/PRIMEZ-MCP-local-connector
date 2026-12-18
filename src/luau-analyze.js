// PRIMEz Luau static analyzer (ESM port of the hub's mcp/luau-analyze.js).
// Shared by the workspace tools so local and cloud report identically.
// Static analysis only — nothing is executed.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const MAX_ANALYZE_CHARS = 200000;

const NOTE =
  "Static analysis only — nothing was executed. Luau-specific syntax (type annotations, continue) may be reported as advisory by the Lua 5.1 parser.";

function analyzeLuau(code) {
  const source = String(code == null ? "" : code);
  if (!source.trim()) {
    return { ok: false, syntaxError: "Code is required.", warnings: [], tips: [], stats: {}, globals: [], services: [], note: NOTE };
  }
  if (source.length > MAX_ANALYZE_CHARS) {
    return {
      ok: false,
      syntaxError: `Code exceeds the ${MAX_ANALYZE_CHARS} character analysis limit.`,
      warnings: [],
      tips: [],
      stats: {},
      globals: [],
      services: [],
      note: NOTE,
    };
  }

  const lines = source.split(/\r?\n/);
  const warnings = [];
  const tips = [];
  const globals = new Set();
  const localNames = new Set();
  const services = new Set();

  // ---- Syntax check (optional dependency) --------------------------------
  let ok = true;
  let syntaxError = null;
  let errorLine = null;
  let parserAvailable = false;
  try {
    const luaparse = require("luaparse");
    parserAvailable = true;
    luaparse.parse(source, { luaVersion: "5.1" });
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND") {
      tips.push("The optional luaparse dependency is not installed; syntax validation was skipped.");
    } else {
      ok = false;
      syntaxError = String((error && error.message) || error);
      const lineMatch = /\[(\d+):|:(\d+):|line (\d+)/i.exec(syntaxError);
      if (lineMatch) errorLine = Number(lineMatch[1] || lineMatch[2] || lineMatch[3]) || null;
    }
  }

  // ---- Line-based heuristics ---------------------------------------------
  const joined = source;
  let functionCount = 0;
  let todoCount = 0;
  let connectCount = 0;
  let disconnectCount = 0;
  const loopStarts = [];

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const trimmed = line.trim();

    if (/\bfunction\b/.test(line) && !/^\s*--/.test(line)) functionCount += 1;
    if (/\b(TODO|FIXME|HACK|XXX)\b/.test(line)) todoCount += 1;

    const serviceMatch = /GetService\(\s*["']([A-Za-z]+)["']\s*\)/.exec(line);
    if (serviceMatch) services.add(serviceMatch[1]);

    if (/:Connect\s*\(/.test(line)) connectCount += 1;
    if (/Disconnect\s*\(/.test(line)) disconnectCount += 1;

    if (/\bwhile\s+(true|1)\s+do\b/.test(line)) loopStarts.push(lineNo);
    if (/\bfor\s+.+\bdo\s*$/.test(line)) loopStarts.push(lineNo);

    // Global assignment: `Name = value` at statement position (not local,
    // not function definition; table fields and index targets don't match).
    const globalAssign = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/.exec(trimmed);
    if (globalAssign && !/^local\b/.test(trimmed)) {
      globals.add(globalAssign[1]);
    }
    const localDecl =
      /\blocal\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*=/g.exec(line) ||
      /^local\s+function\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    if (localDecl) {
      for (const name of localDecl[1].split(/\s*,\s*/)) localNames.add(name);
    }

    if (/\bloadstring\b/.test(line)) {
      warnings.push({
        line: lineNo,
        rule: "loadstring",
        message: "loadstring() executes dynamically built code — a common malware pattern and a sandbox risk. Make sure this input is trusted.",
      });
    }
    if (/[^\w.)'"]\s*wait\s*\(/.test(line) && !/task\.wait/.test(line)) {
      tips.push({ line: lineNo, rule: "legacy-wait", message: "Legacy wait() found — prefer task.wait(), it is more precise and unaffected by throttling." });
    }
    if (/(^|[^\w.])spawn\s*\(/.test(line) && !/task\.spawn/.test(line)) {
      tips.push({ line: lineNo, rule: "legacy-spawn", message: "Legacy spawn() found — prefer task.spawn()." });
    }
  });

  // String concatenation inside loops (linear scan: flag concat usage after a
  // loop start — accumulating `out = out .. x` in a loop is O(n²)).
  for (const startLine of loopStarts.slice(0, 200)) {
    for (let i = startLine; i < Math.min(lines.length, startLine + 40); i += 1) {
      if (/\.\./.test(lines[i]) && !/\.\.\./.test(lines[i]) && !/^\s*--/.test(lines[i])) {
        warnings.push({
          line: i + 1,
          rule: "concat-in-loop",
          message: "String concatenation inside a loop (out = out .. x) creates a new string every iteration — O(n²). Collect into a table and use table.concat instead.",
        });
        break;
      }
    }
  }

  // Tight infinite loops (whole-file heuristic, same as luau_check).
  const hasYield = /task\.wait|task\.defer|task\.sync|[^\.%\w]wait\s*\(|heartbeat|renderstepped|stepped|posed|changed|event|waitfor/i.test(source);
  const tightLoops = (joined.match(/while\s+(true|1)\s+do/g) || []).length;
  if (tightLoops > 0 && !hasYield && !/\bbreak\b/.test(source)) {
    warnings.push({
      line: loopStarts[0] || null,
      rule: "tight-loop",
      message: `Found ${tightLoops} "while true do" loop(s) with no task.wait()/wait() inside and no break — this will freeze or crash the game client. Add task.wait() inside the loop.`,
    });
  }
  if (/\bwhile\s+true\b/.test(source) && !/\bpcall\b/.test(source) && /:Fire|:Invoke|Destroy|Remove/.test(source)) {
    warnings.push({
      line: loopStarts[0] || null,
      rule: "unguarded-remotes",
      message: "Looping code touches remotes/instances without pcall — wrap risky calls in pcall so one error does not kill the whole script.",
    });
  }
  if (connectCount > 0 && disconnectCount === 0) {
    tips.push({
      line: null,
      rule: "connections-not-disconnected",
      message: `${connectCount} .Connect() call(s) but no Disconnect() anywhere — long-lived connections can leak after respawn/teleport. Store and disconnect them on cleanup.`,
    });
  }

  return {
    ok,
    syntaxError,
    errorLine,
    warnings,
    tips,
    stats: {
      lines: lines.length,
      characters: source.length,
      functions: functionCount,
      todos: todoCount,
      loopCount: loopStarts.length,
    },
    globals: [...globals].filter((name) => !localNames.has(name)).slice(0, 50),
    services: [...services].slice(0, 50),
    parserAvailable,
    note: NOTE,
  };
}

export { analyzeLuau, MAX_ANALYZE_CHARS };
