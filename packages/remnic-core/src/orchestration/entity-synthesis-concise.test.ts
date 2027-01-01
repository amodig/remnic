import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parseConfig } from "../config.js";
import { settleEntityMentionIndex } from "../entity-mention-index-cache.js";
import { buildEntityRecallSection } from "../entity-retrieval.js";
import { LocalLlmClient } from "../local-llm.js";
import { chatUsageSnapshot } from "../local-llm-usage.js";
import { ModelRegistry } from "../model-registry.js";
import { normalizeEntityName, parseEntityFile, StorageManager } from "../storage.js";
import { estimateTokenCount } from "../token-estimate.js";
import { EntitySynthesisCoordinator } from "./entity-synthesis-coordinator.js";

const name = "Aster Project";
const id = normalizeEntityName(name, "project");
const original = "Aster was proposed for May 4.";
const correction = "Aster (alias Kajo) may launch on May 9, not May 4. Approval is uncertain.";
const finnish = "Aster (Kajo): mahdollinen aloitus 9.5., ei 4.5. Hyväksyntä on epävarma.";

async function fixture(t: TestContext, limit: number, concise = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "synthesis-concise-"));
  t.after(async () => {
    await settleEntityMentionIndex();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const config = parseConfig({
    memoryDir: dir, workspaceDir: dir, qmdEnabled: false, localLlmEnabled: true,
    localLlmUrl: "https://api.deepseek.com/v1", localLlmModel: "deepseek-flash", localLlmAuthHeader: false,
    localLlmRetry5xxCount: 1, localLlmRetryBackoffMs: 1,
    entitySynthesisConciseEnabled: concise, entitySynthesisMaxTokens: limit,
  });
  const storage = new StorageManager(dir);
  await storage.ensureDirectories();
  const modelRegistry = new ModelRegistry(dir);
  const client = new LocalLlmClient(config, modelRegistry, undefined, { owner: config, route: "fast" });
  t.mock.method(client, "checkAvailability", async () => true);
  const coordinator = new EntitySynthesisCoordinator({
    config, modelRegistry, getStorage: async () => storage,
    fastChatCompletion: (messages, options) => client.chatCompletion(messages, { ...options, forceDisableThinking: true }),
  });
  const append = (facts: string[]) => storage.writeEntity(name, "project", facts, { timestamp: "2026-03-02T00:00:00Z" });
  await storage.writeEntity(name, "project", [original], { timestamp: "2026-03-01T00:00:00Z" });
  await storage.updateEntitySynthesis(id, original, { synthesisTimelineCount: 1, updatedAt: "2026-03-01T00:00:00Z" });
  return { config, storage, append, coordinator };
}

function response(content: string, finish: string | null, prompt = "", status = 200, refusal?: string) {
  return Response.json({
    choices: [{ finish_reason: finish, message: { content, refusal, reasoning_content: "Not a final summary." } }],
    usage: { prompt_tokens: estimateTokenCount(prompt), completion_tokens: estimateTokenCount(content), prompt_cache_hit_tokens: 0 },
  }, { status });
}

for (const [limit, concise] of [[500, false], [500, true], [256, true], [128, true]] as const) {
  test(`paired synthetic updates and recall at ${limit} tokens (concise=${concise})`, async (t) => {
    const { config, storage, coordinator, append } = await fixture(t, limit, concise);
    const prompts: string[] = [];
    const replies = [correction, finnish];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      assert.equal(body.max_tokens, limit);
      assert.equal(body.model, "deepseek-flash");
      const prompt = body.messages.map((m: { content: string }) => m.content).join("\n");
      prompts.push(prompt);
      const full = replies.shift() ?? assert.fail("unexpected call");
      const clipped = full.slice(0, body.max_tokens * 4);
      return response(clipped, clipped === full ? "stop" : "length", prompt);
    });
    for (const fact of [correction, finnish]) {
      await append([fact]);
      assert.equal(await coordinator.processQueue(), 1);
      const entity = parseEntityFile(await storage.readEntity(id));
      assert.equal(entity.synthesis, fact);
      const section = await buildEntityRecallSection({
        config, storage, query: "What is Aster Project?", recentTurns: 6, maxHints: 2,
        maxSupportingFacts: 6, maxRelatedEntities: 3, maxChars: 2400, transcriptEntries: [],
      });
      assert.ok(section?.includes(fact));
    }
    assert.ok(prompts.every(p => p.includes("uncertainty") && p.includes("aliases") === concise));
    assert.ok(prompts[1].includes(`Previous synthesis:\n${correction}`));
    assert.equal(await coordinator.processQueue(), 0);
    const [row] = chatUsageSnapshot(config).rows;
    assert.equal(row.operation, "entity_summary");
    assert.equal(row.successes, 2);
    t.diagnostic(`mock: ${row.inputTokens} input / ${row.outputTokens} output, ${row.retries} retries for 2 persisted summaries`);
    if (!concise) return;

    // Same fixed ASCII replies at each cap: stress the cutoff without simulating model quality.
    const detail = " The revised date is tentative pending confirmation.";
    let persisted = 2;
    for (const repeat of [12, 24]) {
      const full = correction + detail.repeat(repeat);
      await append([`Revision ${repeat}: confirmation still pending.`]);
      const prior = await storage.readEntity(id);
      replies.push(full);
      const fits: boolean = estimateTokenCount(full) <= limit;
      assert.equal(await coordinator.processQueue(), Number(fits));
      if (fits) persisted++;
      else assert.equal(await storage.readEntity(id), prior);
    }
    const [total] = chatUsageSnapshot(config).rows;
    assert.equal(total.priced, 4);
    assert.equal(total.failures, 4 - persisted);
    assert.equal(total.retries, 0);
    assert.ok(total.pricedSubtotalUsd);
    t.diagnostic(`stress mock: ${total.inputTokens}/${total.outputTokens} tokens, ${persisted}/4 persisted, ` +
      `$${(total.pricedSubtotalUsd.min / persisted).toFixed(6)} off-peak per saved update including failures`);
  });
}

test("incomplete final batches never replace the previous synthesis or advance its watermark", async (t) => {
  const { config, storage, coordinator, append } = await fixture(t, 128);
  await append(Array.from({ length: 9 }, (_, i) => `Unconfirmed date ${i}.`));
  const before = await storage.readEntity(id);
  const replies: Response[] = [];
  t.mock.method(globalThis, "fetch", async () => replies.shift() ?? assert.fail("unexpected retry"));
  const invalidReplies = [
    response(correction, "length"), response(correction, "content_filter"), response(correction, null),
    response("", "stop"), response("  ", "stop"), response(correction, "stop", "", 200, "Refused"),
  ];
  for (const invalid of invalidReplies) {
    replies.push(response(correction, "stop"), invalid);
    assert.equal(await coordinator.processQueue(), 0);
    assert.equal(await storage.readEntity(id), before);
    assert.deepEqual(await storage.readEntitySynthesisQueue(), [id]);
  }
  const [row] = chatUsageSnapshot(config).rows;
  assert.equal(row.failures, invalidReplies.length);
  assert.equal(row.priced, 2 * invalidReplies.length);
  assert.equal(row.retries, 0);
});

test("one bounded 5xx retry is metered but only the complete answer is published", async (t) => {
  const { config, storage, coordinator, append } = await fixture(t, 256);
  await append([correction]);
  const replies = [response("", null, "transient", 500), response(correction, "stop")];
  t.mock.method(globalThis, "fetch", async () => replies.shift() ?? assert.fail("unexpected retry"));
  assert.equal(await coordinator.processQueue(), 1);
  assert.equal(parseEntityFile(await storage.readEntity(id)).synthesisVersion, 2);
  const [row] = chatUsageSnapshot(config).rows;
  assert.deepEqual([row.attempts, row.retries, row.priced, row.successes], [2, 1, 2, 1]);
  assert.ok(row.pricedSubtotalUsd);
  t.diagnostic(`mock 5xx retry: ${row.inputTokens}/${row.outputTokens} tokens, $${row.pricedSubtotalUsd.min} for one saved update`);
});

test("the concise prompt is opt-in and zero still disables the entire operation", async (t) => {
  assert.equal(parseConfig({}).entitySynthesisConciseEnabled, false);
  const off = await fixture(t, 0);
  const legacy = await fixture(t, 500, false);
  const fetch = t.mock.method(globalThis, "fetch", async () => response(original, null));
  await off.append([correction]);
  assert.equal(await off.coordinator.processQueue(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  await legacy.append([correction]);
  assert.equal(await legacy.coordinator.processQueue(), 1);
  assert.equal(fetch.mock.callCount(), 1);
});
