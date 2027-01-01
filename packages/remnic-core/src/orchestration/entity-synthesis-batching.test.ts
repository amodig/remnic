import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { parseConfig } from "../config.js";
import { ChatUsageCall, chatUsageSnapshot } from "../local-llm-usage.js";
import { ModelRegistry } from "../model-registry.js";
import { normalizeEntityName, parseEntityFile, serializeEntityFile, StorageManager } from "../storage.js";
import { estimateTokenCount } from "../token-estimate.js";
import type { PluginConfig } from "../types.js";
import { EntitySynthesisCoordinator } from "./entity-synthesis-coordinator.js";

const name = "Sample Project";
const id = normalizeEntityName(name, "project");
const stamp = "2026-03-04T10:00:00.000Z";
const reply = "The proposed launch date is uncertain.";

async function fixture(t: TestContext, overrides: Partial<PluginConfig> = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "synthesis-batches-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = parseConfig({ memoryDir: dir, entitySynthesisBatchingEnabled: true, ...overrides });
  const storage = new StorageManager(dir);
  await storage.ensureDirectories();
  const prompts: string[] = [];
  const modelRegistry = new ModelRegistry(dir);
  const responses: Array<string | null> = [];
  const coordinator = new EntitySynthesisCoordinator({
    config, modelRegistry,
    getStorage: async (namespace) => {
      assert.equal(namespace, "fixture");
      return storage;
    },
    fastChatCompletion: async (messages, options) => {
      const prompt = messages.map(m => m.content).join("");
      prompts.push(prompt);
      assert.equal(options.maxTokens, config.entitySynthesisMaxTokens);
      const content = responses.length ? responses.shift() : reply;
      if (!content) return null;
      const call = new ChatUsageCall({ owner: config, route: "fast" }, options.operation ?? "", "https://api.deepseek.com/v1", "deepseek-flash");
      call.attempt();
      call.report({ prompt_tokens: estimateTokenCount(prompt), completion_tokens: estimateTokenCount(content), prompt_cache_hit_tokens: 0 });
      call.succeeded = true;
      call.finish();
      return { content };
    },
  });
  const seed = (facts: string[]) => storage.writeEntity(name, "project", facts, {
    timestamp: stamp, source: "extraction", sessionKey: "fixture-session", principal: "agent:main",
  });
  return { config, coordinator, storage, prompts, modelRegistry, seed, responses };
}

test("same ordered evidence and one durable refresh with fewer synthetic calls and tokens", async (t) => {
  const facts = Array.from({ length: 64 }, (_, i) => `Milestone ${i} is tentative.`);
  const tokens: number[] = [];
  for (const enabled of [false, true]) {
    const { config, coordinator, storage, prompts, seed } = await fixture(t, { entitySynthesisBatchingEnabled: enabled });
    await seed(facts);
    const start = performance.now();
    assert.equal(await coordinator.processQueue("fixture", 1), 1);
    const elapsed = performance.now() - start;
    assert.equal(await coordinator.processQueue("fixture", 1), 0);
    const stored = parseEntityFile(await storage.readEntity(id));
    assert.equal(stored.synthesis, reply);
    assert.equal(stored.synthesisTimelineCount, facts.length);
    assert.equal(stored.synthesisVersion, 1);
    assert.deepEqual(prompts.flatMap(p => p.match(/Milestone \d+ is tentative\./g) ?? []), facts);
    assert.ok(prompts.every(p => p.includes("source=extraction, session=fixture-session, principal=agent:main")));
    assert.ok(prompts.slice(1).every(p => p.includes(`Previous synthesis:\n${reply}`)));
    const { rows } = chatUsageSnapshot(config);
    assert.ok(rows.every(row => row.operation === "entity_summary" && row.retries === 0));
    const calls = rows.reduce((sum, row) => sum + row.calls, 0);
    const input = rows.reduce((sum, row) => sum + row.inputTokens, 0);
    const output = rows.reduce((sum, row) => sum + row.outputTokens, 0);
    assert.equal(calls, enabled ? 2 : 8);
    tokens.push(input + output);
    t.diagnostic(`mock ${enabled ? "bounded" : "legacy"}: ${calls} calls, ${input}/${output} estimated tokens, ${elapsed.toFixed(1)} ms`);
  }
  assert.ok(tokens[1] < tokens[0]);
});

test("respect the prompt, output reserve, changing summary and UTF-8 evidence", async (t) => {
  const { coordinator, prompts, seed } = await fixture(t, { localLlmMaxContext: 1024, entitySynthesisMaxTokens: 200 });
  const facts = Array.from({ length: 10 }, (_, i) => `Arvio ${i}: ${"東京".repeat(16)} epävarma.`);
  await seed(facts);
  assert.equal(await coordinator.processQueue("fixture"), 1);
  assert.ok(prompts.length > 1);
  assert.ok(prompts.every(p => Buffer.byteLength(p) + 128 + 200 <= 1024));
  assert.deepEqual(prompts.flatMap(p => p.match(/Arvio \d+: 東京.* epävarma\./g) ?? []), facts);
});

test("a non-fitting item stays stale, does not cost a call and does not starve the next entity", async (t) => {
  const { coordinator, storage, prompts, seed } = await fixture(t, { localLlmMaxContext: 1024 });
  await seed(["A".repeat(1100)]);
  await storage.writeEntity("Other Project", "project", ["Another fact."], { timestamp: "2026-03-01T10:00:00Z" });
  assert.equal(await coordinator.processQueue("fixture", 1), 0);
  assert.equal(prompts.length, 0);
  assert.equal(await coordinator.processQueue("fixture", 1), 1);
  assert.deepEqual(await storage.readEntitySynthesisQueue(), [id]);
  assert.equal(parseEntityFile(await storage.readEntity(id)).synthesis, undefined);
});

test("an edit between the final fingerprint check and the locked write wins", async (t) => {
  const { coordinator, storage, seed } = await fixture(t);
  await seed(["The launch is planned."]);
  const update = storage.updateEntitySynthesis.bind(storage);
  storage.updateEntitySynthesis = async (...args) => {
    await seed(["The launch is cancelled."]);
    return update(...args);
  };
  assert.equal(await coordinator.processQueue("fixture"), 0);
  const stored = parseEntityFile(await storage.readEntity(id));
  assert.equal(stored.synthesis, undefined);
  assert.equal(stored.timeline.length, 2);
  assert.deepEqual(await storage.readEntitySynthesisQueue(), [id]);
});

test("the selected fast window limits input even when the main context is larger", async (t) => {
  const { coordinator, modelRegistry, seed, prompts, storage, responses } = await fixture(t, {
    localLlmFastEnabled: true, localLlmFastModel: "small-fast", localLlmMaxContext: 32_768,
  });
  modelRegistry.setCapabilities("small-fast", {
    source: "manual", contextWindow: 1024, typicalOutputTokens: 500,
    maxPositionEmbeddings: 4096, supportsExtendedContext: false,
  });
  await seed(["A proposal.", "A conflicting proposal.", "No decision yet."]);
  const before = await storage.readEntity(id);
  responses.push("Large summary. ".repeat(20));
  assert.equal(await coordinator.processQueue("fixture"), 0);
  assert.equal(prompts.length, 1);
  assert.ok(Buffer.byteLength(prompts[0]) <= 1024 - 500 - 128);
  assert.equal(await storage.readEntity(id), before);
});

test("a failed follow-up cannot publish partial evidence; retry starts at the original watermark", async (t) => {
  const { coordinator, storage, seed, prompts, responses } = await fixture(t);
  await seed(Array.from({ length: 33 }, (_, i) => `Timeline event ${i}.`));
  const before = await storage.readEntity(id);
  responses.push(reply, null);
  assert.equal(await coordinator.processQueue("fixture"), 0);
  assert.equal(await storage.readEntity(id), before);
  assert.deepEqual(await storage.readEntitySynthesisQueue(), [id]);
  assert.equal(await coordinator.processQueue("fixture"), 1);
  assert.deepEqual(prompts.slice(0, 2), prompts.slice(2));
  assert.equal(parseEntityFile(await storage.readEntity(id)).synthesisTimelineCount, 33);
});

test("structured reordering does not trigger a rewrite; edits and deletions use current evidence", async (t) => {
  const { coordinator, config, storage, prompts } = await fixture(t);
  const facts = ["Launch postponed.", "Launch still possible."];
  await storage.writeEntity(name, "project", [], {
    timestamp: stamp, structuredSections: [{ key: "beliefs", title: "Beliefs", facts }],
  });
  const change = async (updated: string[]) => {
    const entity = parseEntityFile(await storage.readEntity(id));
    entity.structuredSections = [{ key: "beliefs", title: "Beliefs", facts: updated }];
    entity.facts = updated;
    await writeFile(path.join(config.memoryDir, "entities", `${id}.md`), serializeEntityFile(entity));
    return coordinator.processQueue("fixture");
  };
  assert.equal(await coordinator.processQueue("fixture"), 1);
  assert.ok(facts.every(fact => prompts[0].includes(`section=Beliefs: ${fact}`)));
  assert.equal(await change([...facts].reverse()), 0);
  assert.equal(await change([facts[0], "Date corrected."]), 1);
  assert.match(prompts[1], /Date corrected\./);
  assert.doesNotMatch(prompts[1], /Launch still possible/);
  assert.equal(await change(["Date corrected."]), 1);
  assert.doesNotMatch(prompts[2], /Launch postponed/);
});

test("disabled synthesis and zero allowances make no calls; gateway retains groups of eight", async (t) => {
  assert.equal(parseConfig({}).entitySynthesisBatchingEnabled, false);
  for (const settings of [{ entitySummaryEnabled: false }, { entitySynthesisMaxTokens: 0 }]) {
    const { coordinator, seed, prompts } = await fixture(t, settings);
    await seed(["A queued fact."]);
    assert.equal(await coordinator.processQueue("fixture"), 0);
    assert.equal(prompts.length, 0);
  }
  const { coordinator, seed, prompts } = await fixture(t, { modelSource: "gateway" });
  await seed(Array.from({ length: 9 }, (_, i) => `Evidence ${i}.`));
  assert.equal(await coordinator.processQueue("fixture", 0), 0);
  assert.equal(await coordinator.processQueue("fixture"), 1);
  assert.equal(prompts.length, 2);
});
