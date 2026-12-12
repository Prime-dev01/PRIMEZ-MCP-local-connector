// Roblox executor bridge (HTTP polling transport).
//
// Protocol adapted from roblox-executor-mcp (MIT, Copyright 2026 upio):
//   POST /register {username,userId,placeId,jobId,placeName} -> {clientId}
//   GET  /poll?clientId=<id>  (long-poll, returns a JSON array of command
//        strings, each {"id":..., <type args>}; empty -> 204 after timeout)
//   POST /respond {id, success, output?} or {id, success:false, error}
//
// This module is transport + registry only. src/bridge.luau is the in-game
// client that registers, polls, runs handlers, and responds.

import http from "node:http";
import { randomUUID } from "node:crypto";

export const DEFAULT_POLL_TIMEOUT_MS = 10_000; // mirrors upstream HTTP_POLL_TIMEOUT
export const DEFAULT_TOOL_TIMEOUT_MS = 15_000; // mirrors upstream TOOL_RESPONSE_TIMEOUT
const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB, mirrors upstream MCP HTTP limit
const MAX_PENDING_COMMANDS = 100;
const CLIENT_STALE_MS = 120_000;

export class BridgeHub {
  constructor({
    pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
    toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  } = {}) {
    this.pollTimeoutMs = pollTimeoutMs;
    this.toolTimeoutMs = toolTimeoutMs;
    this.clients = new Map(); // clientId -> client record
    this.resolvers = new Map(); // jobId -> {resolve, reject, timer}
    this.activeClientId = null; // session default, set via set_active_client
  }

  register(info = {}) {
    const clientId = randomUUID();
    const client = {
      clientId,
      username: typeof info.username === "string" && info.username ? info.username : "Unknown",
      userId: Number(info.userId) || 0,
      placeId: Number(info.placeId) || 0,
      jobId: typeof info.jobId === "string" ? info.jobId : "",
      placeName: typeof info.placeName === "string" && info.placeName ? info.placeName : "Unknown",
      transport: "http",
      connectedAt: Date.now(),
      lastSeen: Date.now(),
      pendingCommands: [],
      pendingPollResolve: null,
    };
    this.clients.set(clientId, client);
    if (!this.activeClientId) this.activeClientId = clientId;
    return client;
  }

  unregister(clientId) {
    this.clients.delete(clientId);
    if (this.activeClientId === clientId) this.activeClientId = null;
  }

  pruneStale(now = Date.now()) {
    for (const client of this.clients.values()) {
      if (now - client.lastSeen > CLIENT_STALE_MS) this.unregister(client.clientId);
    }
  }

  listClients(now = Date.now()) {
    this.pruneStale(now);
    return [...this.clients.values()].map((c) => ({
      clientId: c.clientId,
      username: c.username,
      userId: c.userId,
      placeId: c.placeId,
      placeName: c.placeName,
      jobId: c.jobId,
      transport: c.transport,
      active: this.activeClientId === c.clientId,
      connectedSeconds: Math.round((now - c.connectedAt) / 1000),
      idleSeconds: Math.round((now - c.lastSeen) / 1000),
    }));
  }

  // Resolve the target client. An explicit id never silently falls back to
  // another client (same semantics as upstream list-clients/set-active-client).
  resolveClient(clientId) {
    if (clientId) {
      const client = this.clients.get(clientId);
      if (!client) {
        throw new Error(
          `Roblox client "${clientId}" is not connected. Call bridge_status to list connected clients.`,
        );
      }
      return client;
    }
    if (this.activeClientId && this.clients.has(this.activeClientId)) {
      return this.clients.get(this.activeClientId);
    }
    const [only] = this.clients.values();
    if (only) return only;
    throw new Error(
      "No Roblox client is connected. In your executor run the loader from the README (it fetches /script.luau from this connector), then call bridge_status again.",
    );
  }

  setActiveClient(clientId) {
    if (clientId === null || clientId === "") {
      this.activeClientId = null;
      return null;
    }
    if (!this.clients.has(clientId)) {
      throw new Error(`Roblox client "${clientId}" is not connected. Call bridge_status to list connected clients.`);
    }
    this.activeClientId = clientId;
    return clientId;
  }

  // Queue a call for a client and wait for its /respond. Resolves with the
  // client's raw output string, rejects with its error string or on timeout.
  call(clientId, type, args = {}, timeoutMs = this.toolTimeoutMs) {
    const client = this.resolveClient(clientId);
    const id = randomUUID();
    const message = JSON.stringify({ id, type, ...args });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.resolvers.delete(id);
        reject(new Error(
          `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Roblox client response to "${type}". ` +
          "The client may be lagging, disconnected, or still executing.",
        ));
      }, timeoutMs);
      this.resolvers.set(id, { resolve, reject, timer });
      this.dispatch(client, message);
    });
  }

  dispatch(client, message) {
    if (client.pendingPollResolve) {
      const finish = client.pendingPollResolve;
      client.pendingPollResolve = null;
      finish([message]);
      return;
    }
    if (client.pendingCommands.length >= MAX_PENDING_COMMANDS) {
      client.pendingCommands.shift(); // oldest job will time out server-side
    }
    client.pendingCommands.push(message);
  }

  handleResponse(data) {
    if (!data || typeof data.id !== "string") return false;
    const pending = this.resolvers.get(data.id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.resolvers.delete(data.id);
    if (data.success === false || (data.error !== undefined && data.output === undefined)) {
      pending.reject(new Error(typeof data.error === "string" ? data.error : "Roblox client returned an error."));
    } else {
      pending.resolve(typeof data.output === "string" ? data.output : JSON.stringify(data.output ?? null));
    }
    return true;
  }

  // Long-poll: resolves with command strings (possibly empty) within timeout.
  poll(client, timeoutMs = this.pollTimeoutMs, signal) {
    client.lastSeen = Date.now();
    if (client.pendingCommands.length > 0) {
      const commands = client.pendingCommands;
      client.pendingCommands = [];
      return Promise.resolve(commands);
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (commands) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (client.pendingPollResolve === finish) client.pendingPollResolve = null;
        resolve(commands);
      };
      const timer = setTimeout(() => finish([]), timeoutMs);
      client.pendingPollResolve = finish;
      signal?.addEventListener?.("abort", () => finish([]), { once: true });
    });
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds the 1 MiB limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

// createBridgeServer(hub, {token, bridgeScript}) -> http.Server (not listening)
export function createBridgeServer(hub, { token = null, bridgeScript = "" } = {}) {
  const authorized = (req) => !token || req.headers["x-primez-token"] === token;

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;

      if (req.method === "GET" && path === "/healthz") {
        return sendJson(res, 200, { ok: true, clients: hub.listClients().length });
      }

      if (req.method === "GET" && (path === "/script.luau" || path === "/bridge.luau")) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end(bridgeScript);
      }

      if (!authorized(req)) {
        return sendJson(res, 401, { error: "Invalid or missing x-primez-token header." });
      }

      if (req.method === "POST" && path === "/register") {
        const info = await readJsonBody(req);
        const client = hub.register(info);
        return sendJson(res, 200, { clientId: client.clientId });
      }

      if (req.method === "GET" && path === "/poll") {
        const clientId = url.searchParams.get("clientId");
        if (!clientId) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          return res.end("Missing clientId query parameter");
        }
        const client = hub.clients.get(clientId);
        if (!client) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          return res.end("Unknown clientId");
        }
        const controller = new AbortController();
        req.on("close", () => controller.abort());
        const commands = await hub.poll(client, undefined, controller.signal);
        if (commands.length === 0) {
          res.writeHead(204);
          return res.end();
        }
        // Commands are pre-serialized JSON strings; send as a JSON array.
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end("[" + commands.join(",") + "]");
      }

      if (req.method === "POST" && path === "/respond") {
        const data = await readJsonBody(req);
        hub.handleResponse(data);
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end("OK");
      }

      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found. Routes: GET /script.luau, POST /register, GET /poll, POST /respond, GET /healthz");
    } catch (err) {
      if (!res.headersSent) sendJson(res, 400, { error: err instanceof Error ? err.message : "Bad request." });
      else res.end();
    }
  });
}
