import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PluginConfig } from "./types.js";

export type ChatUsageScope = { owner: PluginConfig; route: "main" | "fast" | "drain" };
const operations = new Set([
  "extraction", "proactive_extraction", "consolidation", "profile_consolidation", "identity_consolidation",
  "day_summary", "hourly_summary", "hourly_summary_extended", "memory_summarization", "lcm-summarize",
  "contradiction_verification", "dependency_revalidation", "link_suggestion", "entity_summary", "rerank",
  "recognition-tier", "semantic-consolidation", "semantic-merge-judge", "extraction-faithfulness", "extraction-judge",
  "correction-classify", "contradiction-judge", "briefing-followups", "deep-recall-policy", "timeline-analysis",
  "support-passport-answer", "support-passport-draft", "architecture-card-summary", "meeting-summary",
  "tmt_summary", "compression_guideline_semantic_refinement", "xray-counterfactual", "unspecified",
]);
// Never retain arbitrary operation strings, private model names, endpoint paths or credentials.
const salt = randomUUID();
const boundedLabel = z.string().max(512);
function opaque(value: string): string {
  if (!boundedLabel.safeParse(value).success) return "other";
  return `other-${createHash("sha256").update(salt).update(value).digest("hex").slice(0, 12)}`;
}

// USD per million tokens, https://api-docs.deepseek.com/quick_start/pricing/ (2026-12-31).
const flash = Object.freeze({ cached: 0.003, input: 0.15, output: 0.6 });
const pro = Object.freeze({ cached: 0.022, input: 0.66, output: 1.98 });
function rates(model: string) {
  if (model === "deepseek-flash" || model === "deepseek-v4-flash" || model === "deepseek-v4-flash-vision-exp") return flash;
  if (model === "deepseek-v4-pro") return pro;
  return null;
}

function counters(day: string, route: string, provider: string, model: string, operation: string) {
  return {
    day, route, provider, model, operation, calls: 0, successes: 0, failures: 0, attempts: 0, retries: 0,
    budgetDenials: 0, reported: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheUnknown: 0,
    priced: 0, lowNanoUsd: 0, highNanoUsd: 0,
  };
}
type Row = ReturnType<typeof counters>;
const histories = new WeakMap<PluginConfig, Map<string, Map<string, Row>>>();
const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

function dimensions(scope: ChatUsageScope, op: string, url: string, model: string) {
  const origin = URL.parse(url)?.origin ?? "invalid";
  const provider = origin === "https://api.deepseek.com" ? "deepseek" : origin === "https://api.openai.com" ? "openai" : opaque(origin);
  const route = scope.route === "fast" || scope.route === "drain" ? scope.route : "main";
  return { owner: scope.owner, route, provider, model: rates(model) ? model : opaque(model), operation: operations.has(op) ? op : "other" };
}

function bucket(scope: ReturnType<typeof dimensions>, at: Date): Row {
  let days = histories.get(scope.owner);
  if (!days) histories.set(scope.owner, days = new Map());
  const day = at.toISOString().slice(0, 10);
  let rows = days.get(day);
  if (!rows) {
    days.set(day, rows = new Map());
    if (days.size > 7) days.delete([...days.keys()].sort()[0]);
  }
  const { route, provider, model, operation } = scope;
  const key = [route, provider, model, operation].join(":");
  const existing = rows.get(key);
  if (existing) return existing;
  if (rows.size >= 128) {
    if (!rows.has("overflow")) rows.set("overflow", counters(day, "overflow", "other", "other", "other"));
    return rows.get("overflow")!;
  }
  const row = counters(day, route, provider, model, operation);
  rows.set(key, row);
  return row;
}

function tokens(n: number | undefined): n is number {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;
}

type WireUsage = {
  prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number; prompt_tokens_details?: { cached_tokens?: number };
};

/** One executed chat call, not a queue admission or a health probe. Retries reuse this object. */
export class ChatUsageCall {
  private readonly scope: ReturnType<typeof dimensions>;
  private readonly call: Row;
  private current: Row;
  private attempted = 0;
  private at = new Date();
  succeeded = false;

  constructor(scope: ChatUsageScope, op: string, url: string, model: string) {
    this.scope = dimensions(scope, op, url, model);
    this.call = this.current = bucket(this.scope, this.at);
    this.call.calls++;
  }

  attempt = () => {
    this.at = new Date();
    this.current = bucket(this.scope, this.at);
    this.current.attempts++;
    if (this.attempted++ > 0) this.current.retries++;
  };

  rejected(error: Error) {
    // The operator's reservation guard throws before fetch, not on HTTP 429.
    if (this.attempted && "code" in error && error.code === "REMNIC_DEEPSEEK_REQUEST_BUDGET") {
      this.current.attempts--;
      if (--this.attempted > 0) this.current.retries--;
      this.current.budgetDenials++;
    }
  }

  failedResponse(body: string) {
    // A non-2xx response may report usage too, including a rejected schema before a retry.
    if (body.length > 65_536) return;
    try { this.report(JSON.parse(body)?.usage); } catch { /* No usable provider counters. */ }
  }

  report(usage?: WireUsage) {
    const input = usage?.prompt_tokens, output = usage?.completion_tokens;
    if (!tokens(input) || !tokens(output)) return;
    const row = this.current;
    row.reported++;
    row.inputTokens += input;
    row.outputTokens += output;
    const hit = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens;
    const miss = usage?.prompt_cache_miss_tokens;
    const cached = hit ?? (tokens(miss) ? input - miss : undefined);
    if (!tokens(cached) || cached > input || (miss !== undefined && miss !== input - cached)) {
      row.cacheUnknown++;
      return;
    }
    row.cachedInputTokens += cached;
    const rate = this.scope.provider === "deepseek" && rates(this.scope.model);
    if (!rate) return;
    const hour = this.at.getUTCHours(), weekday = this.at.getUTCDay();
    const peak = weekday >= 1 && weekday <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
    // Weekday peak windows are off-peak on Chinese public holidays. Bound rather than guess.
    const base = Math.round(1000 * (rate.cached * cached + rate.input * (input - cached) + rate.output * output));
    row.priced++;
    row.lowNanoUsd += base;
    row.highNanoUsd += peak ? 2 * base : base;
  }

  finish() {
    if (this.succeeded) this.call.successes++;
    else this.call.failures++;
  }
}

export function chatUsageSnapshot(config: PluginConfig) {
  const rows = [];
  for (const day of histories.get(config)?.values() ?? []) {
    for (const { lowNanoUsd, highNanoUsd, ...row } of day.values()) {
      rows.push({
        ...row, unknownUsage: row.attempts - row.reported,
        pricedSubtotalUsd: row.priced ? { min: lowNanoUsd / 1e9, max: highNanoUsd / 1e9 } : null,
      });
    }
  }
  return {
    processStartedAt, pricing: "DeepSeek 2026-12-31; weekday peak up to 2x; estimates for priced attempts only",
    offPeakUsdPerMillion: { flash, pro }, rows,
  };
}
