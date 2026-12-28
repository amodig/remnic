/**
 * Stale-while-revalidate cache for the slow probes behind `/health`.
 *
 * Serve fresh results for one TTL, then allow one more TTL of stale reads
 * during refresh. After that, even the first poll after a long idle period
 * must wait for the shared probe. Failed or hung refreshes drop the entry.
 */

import { log } from "./logger.js";

export const HEALTH_CACHE_TTL_MS = 30_000;
/** Longer than the sum of the QMD health probe timeouts (2 s + 2 s + 5 s). */
const HEALTH_REFRESH_TIMEOUT_MS = 60_000;

export class HealthSwrCache<T> {
  private readonly entries = new Map<string, { value: T; atMs: number }>();
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(
    private readonly options: { ttlMs?: number; refreshTimeoutMs?: number; clock?: () => number } = {},
  ) {}

  get(key: string, compute: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    const ttl = this.options.ttlMs ?? HEALTH_CACHE_TTL_MS;
    const age = cached ? (this.options.clock ?? Date.now)() - cached.atMs : Infinity;
    if (cached && age >= 0 && age < ttl) return Promise.resolve(cached.value);
    const refresh = this.inFlight.get(key) ?? this.refresh(key, compute);
    if (!cached || age < 0 || age >= 2 * ttl) return refresh;
    refresh.catch((error: Error) => log.debug(`health refresh failed for ${key}: ${error.message}`));
    return Promise.resolve(cached.value);
  }

  private refresh(key: string, compute: () => Promise<T>): Promise<T> {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error(`health probe ${key} timed out`)),
      this.options.refreshTimeoutMs ?? HEALTH_REFRESH_TIMEOUT_MS,
    );
    timer.unref?.();
    const run = async (): Promise<T> => {
      try {
        // Deferred so a synchronous throw cannot settle this run before it is registered.
        const value = await Promise.race([Promise.resolve().then(compute), timeout.promise]);
        this.entries.set(key, { value, atMs: (this.options.clock ?? Date.now)() });
        return value;
      } catch (error) {
        this.entries.delete(key);
        throw error;
      } finally {
        clearTimeout(timer);
        this.inFlight.delete(key);
      }
    };
    const pending = run();
    this.inFlight.set(key, pending);
    return pending;
  }
}
