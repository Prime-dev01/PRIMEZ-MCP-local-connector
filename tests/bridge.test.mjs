import { test } from "node:test";
import assert from "node:assert/strict";
import { BridgeHub, createBridgeServer } from "../src/bridge-server.js";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

// Minimal fake Roblox client speaking the register/poll/respond protocol.
function startFakeClient(base, { respond = true } = {}) {
  const state = { received: [], stopped: false, clientId: null };
  const loop = (async () => {
    const reg = await fetch(base + "/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "Tester", userId: 42, placeId: 123, placeName: "TestPlace", jobId: "job-1" }),
    });
    const { clientId } = await reg.json();
    state.clientId = clientId;
    while (!state.stopped) {
      let res;
      try {
        res = await fetch(`${base}/poll?clientId=${clientId}`, { signal: AbortSignal.timeout(5_000) });
      } catch {
        continue;
      }
      if (res.status === 204) continue;
      if (res.status !== 200) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      const commands = await res.json();
      for (const cmd of commands) {
        state.received.push(cmd);
        if (!respond) continue;
        await fetch(base + "/respond", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: cmd.id,
            success: true,
            output: JSON.stringify({ echoType: cmd.type, ok: true }),
          }),
        });
      }
    }
  })();
  return { state, loop, stop: () => { state.stopped = true; } };
}

async function waitForClientId(fake) {
  for (let i = 0; i < 100; i++) {
    if (fake.state.clientId) return fake.state.clientId;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("fake client never registered");
}

test("bridge register/poll/respond round trip", async () => {
  const hub = new BridgeHub();
  const server = createBridgeServer(hub);
  const base = await listen(server);
  const fake = startFakeClient(base);
  try {
    const clientId = await waitForClientId(fake);
    const clients = hub.listClients();
    assert.equal(clients.length, 1);
    assert.equal(clients[0].username, "Tester");
    assert.equal(clients[0].placeId, 123);

    const output = await hub.call(clientId, "get-game-info", {}, 5_000);
    assert.deepEqual(JSON.parse(output), { echoType: "get-game-info", ok: true });
    assert.equal(fake.state.received[0].type, "get-game-info");
    assert.ok(fake.state.received[0].id);
  } finally {
    fake.stop();
    server.close();
  }
});

test("explicit unknown clientId is rejected, never silently switched", async () => {
  const hub = new BridgeHub();
  assert.throws(() => hub.call("no-such-client", "get-game-info", {}, 1_000), /not connected/);
  assert.throws(() => hub.setActiveClient("no-such-client"), /not connected/);
});

test("call times out when the client never responds", async () => {
  const hub = new BridgeHub();
  const server = createBridgeServer(hub);
  const base = await listen(server);
  const fake = startFakeClient(base, { respond: false });
  try {
    const clientId = await waitForClientId(fake);
    await assert.rejects(hub.call(clientId, "execute", { code: "print(1)" }, 150), /Timed out/);
  } finally {
    fake.stop();
    server.close();
  }
});

test("poll with unknown clientId returns 404", async () => {
  const hub = new BridgeHub();
  const server = createBridgeServer(hub);
  const base = await listen(server);
  try {
    const res = await fetch(base + "/poll?clientId=missing");
    assert.equal(res.status, 404);
    const health = await (await fetch(base + "/healthz")).json();
    assert.equal(health.ok, true);
  } finally {
    server.close();
  }
});

test("bridge token is enforced when configured", async () => {
  const hub = new BridgeHub();
  const server = createBridgeServer(hub, { token: "s3cret-token" });
  const base = await listen(server);
  try {
    const noToken = await fetch(base + "/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "Tester" }),
    });
    assert.equal(noToken.status, 401);

    const withToken = await fetch(base + "/register", {
      method: "POST",
      headers: { "content-type": "application/json", "x-primez-token": "s3cret-token" },
      body: JSON.stringify({ username: "Tester" }),
    });
    assert.equal(withToken.status, 200);
    const { clientId } = await withToken.json();
    assert.ok(clientId);
  } finally {
    server.close();
  }
});
