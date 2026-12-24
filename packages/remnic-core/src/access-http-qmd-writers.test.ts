import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { handleMaintenanceAdmin } from "./access-http-maintenance.js";
import test from "node:test";
import { EngramAccessHttpServer } from "./access-http.js";
import type { EngramAccessService } from "./access-service.js";
import { resumeQmdWriters, scheduleQmdCommand } from "./qmd-writer-control.js";

const root = "/engram/v1/admin/qmd-writers";

test("only the primary operator can inspect, pause or resume QMD writers", async (t) => {
  const server = new EngramAccessHttpServer({
    service: {} as EngramAccessService,
    port: 0,
    authToken: "owner",
    authTokens: ["secondary"],
    authTokenEntriesGetter: () => [
      { token: "legacy", connector: "cli" },
      { token: "unrestricted", connector: "cli", capabilities: { version: 1 } },
      { token: "op-scoped", connector: "cli", capabilities: { version: 1, ops: ["memory_get"] } },
      { token: "ns-scoped", connector: "cli", capabilities: { version: 1, namespaces: ["team"] } },
      { token: "oauth", connector: "chatgpt" },
    ],
    tokenPathPolicy: (connector, pathname) => connector !== "chatgpt" || pathname === "/mcp",
    trustPrincipalHeader: true,
  });
  const { port } = await server.start();
  t.after(async () => { resumeQmdWriters(); await server.stop(); });
  const request = (method: string, suffix: string, token?: string) =>
    fetch(`http://127.0.0.1:${port}${root}${suffix}`, {
      method,
      headers: { "x-engram-principal": "owner", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
  const expectState = async (method: string, suffix: string, state: "running" | "draining" | "drained", active = 0) => {
    const response = await request(method, suffix, "owner");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { state, active });
  };
  const expectDenied = async (method: string, suffix: string) => {
    for (const token of ["secondary", "legacy", "unrestricted", "op-scoped", "ns-scoped"]) {
      assert.equal((await request(method, suffix, token)).status, 403, `${method} ${suffix}: ${token}`);
    }
    for (const token of [undefined, "invalid", "oauth"]) {
      assert.equal((await request(method, suffix, token)).status, 401, `${method} ${suffix}: ${token}`);
    }
    assert.equal((await request(method, `${suffix}?token=owner`)).status, 401);
  };

  await expectDenied("GET", "");
  await expectDenied("POST", "/pause");
  assert.equal((await request("GET", "/pause", "owner")).status, 404);
  await expectState("GET", "", "running");
  // The result may settle before the subprocess closes. It still counts as a live writer.
  const child = Object.assign(new EventEmitter(), { kill: () => false });
  await scheduleQmdCommand(true, undefined, () => ({ child, result: Promise.resolve() }));
  try {
    await expectState("POST", "/pause", "draining", 1);
    await expectState("GET", "", "draining", 1);
  } finally {
    child.emit("close", 0, null);
  }
  await expectState("GET", "", "drained");
  await expectState("POST", "/pause", "drained");
  await expectState("POST", "/pause", "drained");
  await expectDenied("POST", "/resume");
  assert.equal((await request("GET", "/resume", "owner")).status, 404);
  await expectState("GET", "", "drained");
  await expectState("POST", "/resume", "running");
  await expectState("POST", "/resume", "running");
  await expectState("GET", "", "running");

  for (const route of ["prepare-stop", "stop-ready", "resume"]) {
    const url = `http://127.0.0.1:${port}/engram/v1/admin/extraction/${route}`;
    const method = route === "stop-ready" ? "GET" : "POST";
    const control = (token: string) => fetch(url, { method, headers: { authorization: `Bearer ${token}` } });
    assert.equal((await control("secondary")).status, 403);
    assert.equal((await control("owner")).status, 503);
  }
});

test("a string-token loader cannot supply a QMD operator when no primary token is configured", async (t) => {
  const server = new EngramAccessHttpServer({
    service: {} as EngramAccessService,
    port: 0,
    authTokensGetter: () => ["legacy"],
  });
  const { port } = await server.start();
  t.after(async () => { resumeQmdWriters(); await server.stop(); });
  const response = await fetch(`http://127.0.0.1:${port}${root}/pause`, {
    method: "POST",
    headers: { authorization: "Bearer legacy" },
  });
  assert.equal(response.status, 403);
});

test("an undelivered prepare response releases only its own pause", async () => {
  for (const delivered of [false, true]) {
    const socket = new Socket();
    const res = new ServerResponse(new IncomingMessage(socket));
    let cancelled = false;
    await handleMaintenanceAdmin(
      "POST", "/engram/v1/admin/extraction/prepare-stop", res, () => true,
      (code) => assert.equal(code, 200),
      () => ({
        prepareStop: async () => () => { cancelled = true; },
        readyToStop: async () => true,
        resumeAfterMaintenance: () => assert.fail("must not resume a different attempt"),
      }), new AbortController().signal,
    );
    if (delivered) res.emit("finish");
    const closed = once(socket, "close");
    socket.destroy();
    await closed;
    assert.equal(cancelled, !delivered);
  }
});
