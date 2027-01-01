/**
 * Entity synthesis coordinator — extracted from the orchestrator (issue #1526).
 *
 * Owns the entity-synthesis lifecycle: processing the queued entities whose
 * evidence has changed since their last synthesis, gathering timeline +
 * structured-section evidence, deduplicating it, batch-feeding it through the
 * fast-tier LLM to produce a compact "current truth" synthesis, and persisting
 * the result with drift/bookkeeping metadata.
 *
 * Moved here (behavior-preserving):
 *   - module-level helpers `dedupeEntitySynthesisEvidenceEntries`,
 *     `flattenStructuredSectionEvidence`, `fingerprintEntitySynthesisEvidence`
 *   - the queue-processing method, now owned by this coordinator as
 *     `processQueue` (originally the orchestrator's `processEntitySynthesisQueue`)
 *
 * The orchestrator constructs one instance and exposes it as
 * `orchestrator.entitySynthesisCoordinator`; call sites invoke `processQueue`
 * directly (issue #1800 removed the orchestrator's forwarding delegate once
 * every caller migrated). Storage is resolved per-call via the injected
 * accessor so namespace-scoped and default-namespace calls share one
 * coordinator.
 */

import { createHash } from "node:crypto";

import type { StorageManager } from "../index.js";
import {
  compareEntityTimestamps,
  fingerprintEntityStructuredFacts,
  parseEntityFile,
} from "../storage.js";
import type {
  EntityStructuredSection,
  EntityTimelineEntry,
  PluginConfig,
} from "../types.js";
import { log } from "../logger.js";
import { resolvePipelineProcessingCapabilities, resolvePresentationCapabilities } from "../capabilities.js";
import type { ModelRegistry } from "../model-registry.js";

// ---------------------------------------------------------------------------
// Evidence helpers (moved verbatim from orchestrator.ts module scope)
// ---------------------------------------------------------------------------

/**
 * Deduplicate synthesis-evidence entries by normalized text, keeping the
 * newest and oldest timestamp per unique fact when they differ.
 */
export function dedupeEntitySynthesisEvidenceEntries(
  entries: EntityTimelineEntry[],
): EntityTimelineEntry[] {
  const dedupedEvidenceEntries: EntityTimelineEntry[] = [];
  const evidenceByFact = new Map<string, {
    newest: EntityTimelineEntry;
    oldest: EntityTimelineEntry;
  }>();

  for (const entry of entries) {
    const normalizedFact = entry.text.trim();
    if (!normalizedFact) continue;
    const existing = evidenceByFact.get(normalizedFact);
    if (!existing) {
      evidenceByFact.set(normalizedFact, { newest: entry, oldest: entry });
      continue;
    }
    if (compareEntityTimestamps(entry.timestamp, existing.newest.timestamp) > 0) {
      existing.newest = entry;
    }
    if (compareEntityTimestamps(entry.timestamp, existing.oldest.timestamp) < 0) {
      existing.oldest = entry;
    }
  }

  for (const { newest, oldest } of evidenceByFact.values()) {
    dedupedEvidenceEntries.push(newest);
    const newestKey = [
      newest.timestamp,
      newest.source ?? "",
      newest.sessionKey ?? "",
      newest.principal ?? "",
      newest.text,
    ].join("\u0000");
    const oldestKey = [
      oldest.timestamp,
      oldest.source ?? "",
      oldest.sessionKey ?? "",
      oldest.principal ?? "",
      oldest.text,
    ].join("\u0000");
    if (oldestKey !== newestKey) {
      dedupedEvidenceEntries.push(oldest);
    }
  }

  return dedupedEvidenceEntries;
}

function flattenStructuredSectionEvidence(
  sections: EntityStructuredSection[] | undefined,
): EntityTimelineEntry[] {
  return (sections ?? []).flatMap((section) =>
    section.facts
      .map((fact) => fact.trim())
      .filter((fact) => fact.length > 0)
      .map((fact) => ({
        timestamp: "",
        text: fact,
        source: `section:${section.title}`,
      })),
  );
}

function fingerprintEntitySynthesisEvidence(entity: {
  timeline: EntityTimelineEntry[];
  structuredSections?: EntityStructuredSection[];
}): string {
  const fingerprint = createHash("sha256");
  const timelineEntries = entity.timeline
    .map((entry) => [
      entry.timestamp,
      entry.source ?? "",
      entry.sessionKey ?? "",
      entry.principal ?? "",
      entry.text,
    ].join("\u0000"))
    .sort();
  const timelineEntrySeparator = String.fromCharCode(1);
  const structuredFactsSeparator = String.fromCharCode(2);
  fingerprint.update(timelineEntries.join(timelineEntrySeparator));
  fingerprint.update(structuredFactsSeparator);
  fingerprint.update(fingerprintEntityStructuredFacts(entity) ?? "");
  return fingerprint.digest("hex");
}

const SYNTHESIS_INSTRUCTION =
  "Rewrite the entity synthesis as compact current truth. Preserve uncertainty when evidence conflicts. Return plain text only.";
const CONCISE_INSTRUCTION =
  "Summarize in 1-3 short sentences in the source language. Keep aliases, dates, corrections, negation, conflicts and uncertainty.";

function evidenceLine(entry: EntityTimelineEntry): string {
  const section = entry.source?.startsWith("section:") ? entry.source.slice("section:".length) : "";
  const metadata = [
    `timestamp=${entry.timestamp}`,
    section ? `section=${section}` : entry.source ? `source=${entry.source}` : "",
    entry.sessionKey ? `session=${entry.sessionKey}` : "",
    entry.principal ? `principal=${entry.principal}` : "",
  ].filter(Boolean).join(", ");
  return `- ${metadata}: ${entry.text}`;
}

function synthesisInputBytes(config: PluginConfig, registry: ModelRegistry): number {
  const fast = resolvePipelineProcessingCapabilities(config).localLlmFast;
  const model = fast && config.localLlmFastModel ? config.localLlmFastModel : config.localLlmModel;
  const { contextWindow } = registry.getCapabilities(model);
  const context = Math.min(contextWindow, config.localLlmMaxContext ?? contextWindow);
  // Use one UTF-8 byte per token conservatively, reserving chat framing and the full output.
  return Math.min(8192, context - 128 - config.entitySynthesisMaxTokens);
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

/** Dependencies injected by the orchestrator. */
export interface EntitySynthesisCoordinatorDeps {
  config: PluginConfig;
  modelRegistry: ModelRegistry;
  /** Resolve the storage manager for a namespace (or the default). */
  getStorage: (namespace?: string) => Promise<StorageManager>;
  /** Fast-tier LLM completion (same signature as Orchestrator.fastChatCompletion). */
  fastChatCompletion: (
    messages: Array<{ role: string; content: string }>,
    options: {
      temperature?: number;
      maxTokens?: number;
      timeoutMs?: number;
      operation?: string;
      requireCompleteText?: boolean;
      priority?: "background" | "recall-critical";
    },
  ) => Promise<{ content: string } | null>;
}

/**
 * Coordinates entity synthesis refresh for queued entities. Owns the
 * evidence-gathering, dedup, batched-LLM-synthesis, and persistence logic
 * that previously lived inline in the orchestrator.
 */
export class EntitySynthesisCoordinator {
  private readonly nextEntity = new WeakMap<StorageManager, string>();

  constructor(private readonly deps: EntitySynthesisCoordinatorDeps) {}

  /**
   * Process up to `maxEntities` entities from the synthesis queue for the
   * given namespace. Returns the number of entities whose synthesis was
   * successfully refreshed.
   */
  async processQueue(
    namespace?: string,
    maxEntities: number = 5,
  ): Promise<number> {
    const { config } = this.deps;
    const presentation = resolvePresentationCapabilities(config);
    if (
      !presentation.entitySummary
      || maxEntities <= 0
      || config.entitySynthesisMaxTokens <= 0
    ) return 0;
    const storage = await this.deps.getStorage(namespace);
    const queued = await storage.refreshEntitySynthesisQueue();
    if (!queued.length) return 0;
    const batching = presentation.entitySynthesisBatching && config.modelSource !== "gateway";
    const concise = presentation.entitySynthesisConcise && config.modelSource !== "gateway";
    const instruction = concise ? CONCISE_INSTRUCTION : SYNTHESIS_INSTRUCTION;
    const budget = batching ? synthesisInputBytes(config, this.deps.modelRegistry) : Infinity;
    if (!(budget > 0)) return 0;
    // Non-fitting evidence or a truncated reply must not monopolize a small attempt budget.
    const start = batching || concise ? Math.max(0, queued.indexOf(this.nextEntity.get(storage) ?? "")) : 0;
    let processed = 0;
    let attempted = 0;

    while (attempted < queued.length && attempted < maxEntities) {
      const entityName = queued[(start + attempted) % queued.length];
      attempted += 1;
      if (batching || concise) this.nextEntity.set(storage, queued[(start + attempted) % queued.length]);
      try {
        const raw = await storage.readEntity(entityName);
        if (!raw) continue;
        const entity = parseEntityFile(raw, config.entitySchemas);
        const previousSynthesis = entity.synthesis || entity.summary || "";
        const sortedTimelineEntries = entity.timeline
          .slice()
          .sort((left, right) => compareEntityTimestamps(right.timestamp, left.timestamp));
        const newerTimelineEntries = sortedTimelineEntries.filter(
          (entry) =>
            !entity.synthesisUpdatedAt
            || compareEntityTimestamps(entry.timestamp, entity.synthesisUpdatedAt) > 0,
        );
        const appendedTimelineEntries = entity.synthesisTimelineCount === undefined
          ? []
          : entity.timeline.slice(Math.max(0, entity.synthesisTimelineCount));
        const structuredEvidenceEntries = flattenStructuredSectionEvidence(entity.structuredSections);
        const structuredEvidenceCount = structuredEvidenceEntries.length;
        const structuredEvidenceDigest = fingerprintEntityStructuredFacts(entity);
        const structuredEvidenceDrifted = structuredEvidenceDigest !== (entity.synthesisStructuredFactDigest?.trim() || undefined);
        const appendedStructuredEvidenceEntries = entity.synthesisStructuredFactCount === undefined
          || structuredEvidenceDrifted
          ? structuredEvidenceEntries
          : structuredEvidenceEntries.slice(Math.max(0, entity.synthesisStructuredFactCount));
        const candidateEvidenceEntries = [
          ...newerTimelineEntries,
          ...appendedTimelineEntries,
          ...appendedStructuredEvidenceEntries,
        ]
          .slice()
          .sort((left, right) => compareEntityTimestamps(right.timestamp, left.timestamp));
        const dedupedEvidenceEntries = dedupeEntitySynthesisEvidenceEntries(
          candidateEvidenceEntries.length > 0
            ? candidateEvidenceEntries
            : [...sortedTimelineEntries, ...structuredEvidenceEntries],
        );
        const chronologicalEvidenceEntries = dedupedEvidenceEntries
          .slice()
          .sort((left, right) => compareEntityTimestamps(left.timestamp, right.timestamp));
        if (chronologicalEvidenceEntries.length === 0) continue;
        const latestEvidenceTimestamp = chronologicalEvidenceEntries
          .slice()
          .reverse()
          .map((entry) => entry.timestamp?.trim() || undefined)
          .find((timestamp) => Boolean(timestamp));
        const previousSynthesisUpdatedAt = entity.synthesisUpdatedAt?.trim() || undefined;
        const nextSynthesisUpdatedAt = compareEntityTimestamps(
          latestEvidenceTimestamp,
          previousSynthesisUpdatedAt,
        ) >= 0
          ? latestEvidenceTimestamp
          : previousSynthesisUpdatedAt;
        const heading = `Entity: ${entity.name} (${entity.type})\n\nPrevious synthesis:`;
        const lines = chronologicalEvidenceEntries.map(evidenceLine);
        const available = budget - Buffer.byteLength(instruction + heading + " none\n\nNew evidence:\n");
        if (batching && lines.some(line => Buffer.byteLength(line) > available)) continue;

        let nextSynthesis = previousSynthesis;
        let batchFailed = false;
        for (let index = 0; index < lines.length;) {
          const previous = nextSynthesis ? `\n${nextSynthesis}` : " none";
          const prefix = `${heading}${previous}\n\nNew evidence:\n`;
          const room = budget - Buffer.byteLength(instruction + prefix);
          const first = index;
          let bytes = 0;
          while (index < lines.length && index - first < (batching ? 32 : 8)) {
            const cost = Buffer.byteLength(lines[index]) + (index === first ? 0 : 1);
            if (bytes + cost > room) break;
            bytes += cost;
            index++;
          }
          if (index === first) {
            batchFailed = true;
            break;
          }
          const response = await this.deps.fastChatCompletion(
            [
              { role: "system", content: instruction },
              { role: "user", content: prefix + lines.slice(first, index).join("\n") },
            ],
            {
              temperature: 0.2,
              maxTokens: config.entitySynthesisMaxTokens,
              operation: "entity_summary",
              requireCompleteText: concise,
              priority: "background",
            },
          );
          const synthesis = response?.content?.trim().replace(/^["']|["']$/g, "");
          const maxSynthesisChars = Math.max(2_000, config.entitySynthesisMaxTokens * 8);
          if (!synthesis || synthesis.length < 10 || synthesis.length > maxSynthesisChars) {
            batchFailed = true;
            break;
          }
          nextSynthesis = synthesis;
        }
        if (batchFailed || nextSynthesis.length === 0) continue;
        const latestRaw = await storage.readEntity(entityName);
        if (!latestRaw) continue;
        const latestEntity = parseEntityFile(latestRaw, config.entitySchemas);
        if (
          fingerprintEntitySynthesisEvidence(latestEntity)
          !== fingerprintEntitySynthesisEvidence(entity)
        ) {
          continue;
        }
        await storage.updateEntitySynthesis(entityName, nextSynthesis, {
          expectedRaw: batching || concise ? raw : undefined,
          entityUpdatedAt: new Date().toISOString(),
          synthesisStructuredFactDigest: structuredEvidenceDigest,
          synthesisStructuredFactCount: structuredEvidenceCount,
          synthesisTimelineCount: entity.timeline.length,
          updatedAt: nextSynthesisUpdatedAt,
        });
        processed += 1;
      } catch (err) {
        log.debug(`entity synthesis refresh failed for ${entityName}: ${err}`);
      }
    }

    return processed;
  }
}
