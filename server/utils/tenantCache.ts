/**
 * Bounded, Strictly Tenant-Isolated In-Memory L1 LRU-TTL Cache.
 *
 * Security & Correctness Policy (Phase 3 Performance Engineering):
 * - ALLOWED: Non-secret tenant metadata (branding, workspace config/module profile, public storefront branding).
 * - PROHIBITED:
 *   1. NEVER cache cross-tenant aggregates or unscoped records.
 *   2. NEVER cache authorization, RBAC permissions, JWT verification, or token revocation decisions here.
 *   3. NEVER cache private customer PII across users or across tenants.
 * - Every entry is keyed by explicit normalized namespace + tenant/slug scope and indexed by `organizationId`
 *   so any mutation to an organization atomically invalidates ALL derived keys (both by orgId and by slug).
 * - Hard `maxEntries` cap with lazy expiry + LRU eviction ensures bounded memory under high tenant cardinality.
 */

export interface TenantCacheStats {
  namespace: string;
  size: number;
  maxEntries: number;
  ttlMs: number;
  hits: number;
  misses: number;
  sets: number;
  invalidations: number;
  evictions: number;
  hitRate: number;
}

interface CacheEntry<T> {
  value: T;
  organizationId: string;
  expiresAt: number;
}

export class TenantScopedLruCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly orgKeyIndex = new Map<string, Set<string>>();
  private readonly namespace: string;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly cloneOnRead: ((val: T) => T) | null;

  private hits = 0;
  private misses = 0;
  private sets = 0;
  private invalidations = 0;
  private evictions = 0;

  constructor(options: {
    namespace: string;
    maxEntries?: number;
    ttlMs?: number;
    cloneOnRead?: (val: T) => T;
  }) {
    this.namespace = options.namespace;
    this.maxEntries = Math.max(16, Math.min(10_000, options.maxEntries ?? 500));
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 60_000);
    this.cloneOnRead = options.cloneOnRead ?? null;
  }

  private normalizeOrgId(organizationId: string): string {
    return String(organizationId || '').trim().toLowerCase();
  }

  private deleteInternal(fullKey: string, countAsEviction = false): boolean {
    const existing = this.store.get(fullKey);
    if (!existing) return false;
    this.store.delete(fullKey);
    const orgSet = this.orgKeyIndex.get(existing.organizationId);
    if (orgSet) {
      orgSet.delete(fullKey);
      if (orgSet.size === 0) {
        this.orgKeyIndex.delete(existing.organizationId);
      }
    }
    if (countAsEviction) this.evictions++;
    return true;
  }

  private sweepExpired(now: number): void {
    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAt <= now) {
        this.deleteInternal(key, true);
      }
    }
  }

  get(key: string): T | undefined {
    const fullKey = `${this.namespace}:${key}`;
    const entry = this.store.get(fullKey);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    const now = Date.now();
    if (entry.expiresAt <= now) {
      this.deleteInternal(fullKey, true);
      this.misses++;
      return undefined;
    }
    // LRU touch: move to most-recently-used tail
    this.store.delete(fullKey);
    this.store.set(fullKey, entry);
    this.hits++;
    return this.cloneOnRead ? this.cloneOnRead(entry.value) : entry.value;
  }

  set(key: string, organizationId: string, value: T, customTtlMs?: number): void {
    const normOrg = this.normalizeOrgId(organizationId);
    if (!normOrg) return;
    const fullKey = `${this.namespace}:${key}`;
    const now = Date.now();
    const ttl = customTtlMs !== undefined ? Math.max(500, customTtlMs) : this.ttlMs;

    if (this.store.has(fullKey)) {
      this.deleteInternal(fullKey, false);
    } else if (this.store.size >= this.maxEntries) {
      this.sweepExpired(now);
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.deleteInternal(oldestKey, true);
      }
    }

    const storedValue = this.cloneOnRead ? this.cloneOnRead(value) : value;
    this.store.set(fullKey, {
      value: storedValue,
      organizationId: normOrg,
      expiresAt: now + ttl,
    });
    let orgSet = this.orgKeyIndex.get(normOrg);
    if (!orgSet) {
      orgSet = new Set<string>();
      this.orgKeyIndex.set(normOrg, orgSet);
    }
    orgSet.add(fullKey);
    this.sets++;
  }

  invalidateOrganization(organizationId: string): number {
    const normOrg = this.normalizeOrgId(organizationId);
    if (!normOrg) return 0;
    const orgSet = this.orgKeyIndex.get(normOrg);
    if (!orgSet || orgSet.size === 0) return 0;
    let removed = 0;
    for (const fullKey of Array.from(orgSet)) {
      if (this.deleteInternal(fullKey, false)) {
        removed++;
      }
    }
    this.invalidations += removed;
    return removed;
  }

  invalidateKey(key: string): boolean {
    const removed = this.deleteInternal(`${this.namespace}:${key}`, false);
    if (removed) this.invalidations++;
    return removed;
  }

  clear(): void {
    const count = this.store.size;
    this.store.clear();
    this.orgKeyIndex.clear();
    this.invalidations += count;
  }

  resetStatsForTests(): void {
    this.hits = 0;
    this.misses = 0;
    this.sets = 0;
    this.invalidations = 0;
    this.evictions = 0;
  }

  getStats(): TenantCacheStats {
    const totalLookups = this.hits + this.misses;
    return {
      namespace: this.namespace,
      size: this.store.size,
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
      hits: this.hits,
      misses: this.misses,
      sets: this.sets,
      invalidations: this.invalidations,
      evictions: this.evictions,
      hitRate: totalLookups > 0 ? Number((this.hits / totalLookups).toFixed(4)) : 0,
    };
  }
}

const orgInvalidators = new Set<(organizationId: string) => void>();
const cacheStatsProviders = new Map<string, () => TenantCacheStats>();

/**
 * Registers a tenant-scoped cache invalidator so any organization settings,
 * branding, logo, or status mutation invalidates all derived L1 caches atomically
 * without introducing circular service imports.
 */
export function registerOrganizationCacheInvalidator(fn: (organizationId: string) => void): void {
  orgInvalidators.add(fn);
}

export function invalidateAllOrganizationCaches(organizationId: string): void {
  if (!organizationId || !organizationId.trim()) return;
  for (const fn of orgInvalidators) {
    try {
      fn(organizationId);
    } catch {}
  }
}

/**
 * Registers a safe, non-PII cache stats provider so `/api/health` and observability
 * checks can inspect hit rates and cache sizes without circular imports.
 */
export function registerTenantCacheStatsProvider(name: string, fn: () => TenantCacheStats): void {
  cacheStatsProviders.set(name, fn);
}

export function getAllTenantCacheStats(): Record<string, TenantCacheStats> {
  const out: Record<string, TenantCacheStats> = {};
  for (const [name, fn] of cacheStatsProviders.entries()) {
    try {
      out[name] = fn();
    } catch {}
  }
  return out;
}
