import assert from "node:assert/strict";
import test from "node:test";
import { EngramAccessHttpServer } from "./access-http.js";
import type { EngramAccessService } from "./access-service.js";
import { parseConfig } from "./config.js";
import { LocalLlmClient } from "./local-llm.js";
import { ChatUsageCall, chatUsageSnapshot } from "./local-llm-usage.js";

const endpoint = "https://api.deepseek.com/v1";
const model = "deepseek-flash";
const messages = [{ role: "user", content: "synthetic-private-prompt" }];
const choices = [{ message: { content: "synthetic-private-reply" } }];
const usage = { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 };
function config() {
  return parseConfig({ localLlmEnabled: true, localLlmUrl: endpoint, localLlmModel: model,
    localLlmRetry5xxCount: 1, localLlmRetryBackoffMs: 1, localLlmAuthHeader: false });
}

test("one logical call counts schema fallback and 5xx retry, including error response usage", async (t) => {
  const owner = config();
  t.mock.method(LocalLlmClient.prototype, "checkAvailability", async () => true);
  const responses = [
    Response.json({ error: { message: "response_format type json_schema is not supported" } }, { status: 400 }),
    Response.json({ usage }, { status: 500 }),
    Response.json({ choices, usage }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift() ?? assert.fail("extra dispatch"));
  const result = await new LocalLlmClient(owner).chatCompletion(messages, {
    operation: "consolidation", responseFormat: { type: "json_schema", json_schema: { name: "result", schema: { type: "object" } } },
  });
  assert.equal(result?.content, choices[0].message.content);
  const [row] = chatUsageSnapshot(owner).rows;
  assert.deepEqual([row.calls, row.successes, row.failures, row.attempts, row.retries], [1, 1, 0, 3, 2]);
  assert.deepEqual([row.reported, row.unknownUsage, row.inputTokens, row.cachedInputTokens, row.outputTokens], [2, 1, 200, 80, 20]);
  assert.equal(row.priced, 2);
  assert.equal(row.pricedSubtotalUsd?.min, 0.00003024);
});

test("a budget denial is not a dispatched request, and invalid or missing usage is not a free completion", async (t) => {
  const owner = config();
  t.mock.method(LocalLlmClient.prototype, "checkAvailability", async () => true);
  let n = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++n === 1) throw Object.assign(new Error("synthetic denial"), { code: "REMNIC_DEEPSEEK_REQUEST_BUDGET" });
    if (n === 2) return Response.json({ choices });
    if (n === 3) return Response.json({ choices, usage: { ...usage, prompt_tokens: -1 } });
    return Response.json({ choices: [], usage: { ...usage, prompt_cache_hit_tokens: 101 } });
  });
  const client = new LocalLlmClient(owner);
  assert.equal(await client.chatCompletion(messages), null);
  assert.ok((await client.chatCompletion(messages))?.usage?.totalTokens, "client estimates still returned to caller");
  assert.ok(await client.chatCompletion(messages));
  assert.equal(await client.chatCompletion(messages), null);
  const [row] = chatUsageSnapshot(owner).rows;
  assert.deepEqual([row.calls, row.successes, row.failures, row.attempts, row.budgetDenials], [4, 2, 2, 3, 1]);
  assert.deepEqual([row.reported, row.cacheUnknown, row.unknownUsage, row.pricedSubtotalUsd], [1, 1, 2, null]);
});

test("shared model routes and the dedicated extraction lane retain owner and effective model", async (t) => {
  const owner = config();
  t.mock.method(LocalLlmClient.prototype, "checkAvailability", async () => true);
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices, usage }));
  for (const route of ["main", "fast", "drain"] as const) {
    const client = new LocalLlmClient({ ...owner, localLlmExtractionLaneEnabled: true }, undefined, undefined, { owner, route });
    await client.chatCompletion(messages, { operation: "extraction", priority: "background" });
  }
  await new LocalLlmClient(owner).chatCompletion(messages, { model: "deepseek-v4-pro", operation: "rerank" });
  const rows = chatUsageSnapshot(owner).rows;
  assert.deepEqual(rows.map(r => [r.route, r.model, r.calls, r.attempts]), [
    ["main", model, 1, 1], ["fast", model, 1, 1], ["drain", model, 1, 1], ["main", "deepseek-v4-pro", 1, 1],
  ]);
  assert.deepEqual(chatUsageSnapshot({ ...owner }).rows, []);
});

test("fast-tier summary and refinement operations remain distinguishable", () => {
  const owner = config();
  const operations = ["tmt_summary", "compression_guideline_semantic_refinement"];
  for (const op of operations) new ChatUsageCall({ owner, route: "fast" }, op, endpoint, model).finish();
  assert.deepEqual(chatUsageSnapshot(owner).rows.map(row => row.operation), operations);
});

test("UTC attempts cross midnight and estimate weekday peak bounds without inventing holiday prices", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-27T23:59:59Z") });
  const owner = config();
  const call = new ChatUsageCall({ owner, route: "main" }, "extraction", endpoint, model);
  call.attempt();
  call.report(usage);
  t.mock.timers.tick(3_601_000);
  call.attempt();
  call.report({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } });
  call.finish();
  const [a, b] = chatUsageSnapshot(owner).rows;
  assert.deepEqual([a.day, b.day, a.calls, b.calls, b.retries], ["2026-12-27", "2026-12-28", 1, 0, 1]);
  assert.deepEqual(a.pricedSubtotalUsd, { min: 0.00001512, max: 0.00001512 });
  assert.deepEqual(b.pricedSubtotalUsd, { min: 0.00001512, max: 0.00003024 });
  for (let i = 0; i < 7; i++) {
    t.mock.timers.tick(86_400_000);
    new ChatUsageCall({ owner, route: "main" }, "rerank", endpoint, model).finish();
  }
  assert.equal(chatUsageSnapshot(owner).rows.length, 7);
});

test("only the primary operator can read bounded, sanitized counters", async (t) => {
  const owner = config();
  // SAFETY: this read-only route uses only configRef, with authentication handled by the real HTTP server.
  const server = new EngramAccessHttpServer({ service: { configRef: owner } as EngramAccessService,
    port: 0, authToken: "owner", authTokens: ["connector"] });
  const { port } = await server.start();
  t.after(() => server.stop());
  const url = `http://127.0.0.1:${port}/engram/v1/admin/llm-usage`;
  const get = (token: string) => fetch(url, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await get("connector")).status, 403);
  for (let i = 0; i < 150; i++) {
    const call = new ChatUsageCall({ owner, route: "fast" }, "private-session", "https://private:secret@private.invalid/v1", `private-model-${i}`);
    call.attempt();
    call.report(usage);
    call.finish();
  }
  const response = await get("owner");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.text();
  assert.doesNotMatch(body, /private|secret|invalid/);
  const { rows } = chatUsageSnapshot(owner);
  assert.deepEqual(JSON.parse(body).rows, rows);
  assert.equal(rows.length, 129);
  assert.equal(rows.reduce((total, row) => total + row.calls, 0), 150);
  assert.ok(rows.every(row => row.pricedSubtotalUsd === null));
  const priced = new ChatUsageCall({ owner, route: "main" }, "extraction", endpoint, model);
  priced.attempt();
  priced.report(usage);
  priced.finish();
  const overflow = chatUsageSnapshot(owner).rows.find(row => row.route === "overflow");
  assert.equal(overflow?.priced, 1);
  assert.equal(overflow?.pricedSubtotalUsd?.min, 0.00001512);
});
