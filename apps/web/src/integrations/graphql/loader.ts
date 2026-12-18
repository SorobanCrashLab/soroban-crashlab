/**
 * Per-request DataLoader (#2254).
 *
 * Batches all `load(key)` calls made in the same tick into one call to the
 * batch function and caches the resulting promises for the lifetime of the
 * loader. A new loader set is created per GraphQL request (see `context.ts`),
 * so cached values never leak across requests or users.
 */

import type { GatewayDataSource } from './types';

export type BatchLoadFn<K, V> = (keys: readonly K[]) => Promise<readonly (V | undefined)[]>;

interface PendingLoad<K, V> {
  key: K;
  resolve: (value: V | undefined) => void;
  reject: (reason: unknown) => void;
}

export class DataLoader<K, V> {
  private readonly cache = new Map<K, Promise<V | undefined>>();
  private queue: PendingLoad<K, V>[] = [];
  private scheduled = false;

  constructor(private readonly batchFn: BatchLoadFn<K, V>) {}

  load(key: K): Promise<V | undefined> {
    const cached = this.cache.get(key);
    if (cached) return cached;

    const promise = new Promise<V | undefined>((resolve, reject) => {
      this.queue.push({ key, resolve, reject });
    });
    this.cache.set(key, promise);
    this.schedule();
    return promise;
  }

  loadMany(keys: readonly K[]): Promise<(V | undefined)[]> {
    return Promise.all(keys.map((key) => this.load(key)));
  }

  clear(key: K): void {
    this.cache.delete(key);
  }

  clearAll(): void {
    this.cache.clear();
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    Promise.resolve().then(() => {
      this.scheduled = false;
      void this.dispatch();
    });
  }

  private async dispatch(): Promise<void> {
    const batch = this.queue;
    this.queue = [];
    if (batch.length === 0) return;

    const keys = batch.map((item) => item.key);
    try {
      const values = await this.batchFn(keys);
      if (values.length !== keys.length) {
        throw new Error(
          `DataLoader batch function returned ${values.length} values for ${keys.length} keys`,
        );
      }
      batch.forEach((item, index) => item.resolve(values[index]));
    } catch (error) {
      // Drop rejected entries from the cache so a later call can retry.
      for (const item of batch) this.cache.delete(item.key);
      for (const item of batch) item.reject(error);
    }
  }
}

export interface GatewayLoaders {
  runById: DataLoader<string, import('./types').RunRecord>;
  campaignById: DataLoader<string, import('./types').CampaignRecord>;
  crashById: DataLoader<string, import('./types').CrashRecord>;
  artifactById: DataLoader<string, import('./types').ArtifactRecord>;
  userById: DataLoader<string, import('./types').UserRecord>;
}

/**
 * Creates the loader set for one request. Identity fields (`Crash.run`,
 * `Crash.assignee`, `Run.campaign`, `Artifact.run`) go through these loaders
 * so an N+1-shaped query becomes one batched lookup per entity type.
 */
export function createGatewayLoaders(dataSource: GatewayDataSource): GatewayLoaders {
  return {
    runById: new DataLoader<string, import('./types').RunRecord>(async (ids) => {
      return Promise.all(ids.map((id) => dataSource.getRun(id)));
    }),
    campaignById: new DataLoader<string, import('./types').CampaignRecord>(async (ids) => {
      return Promise.all(ids.map((id) => dataSource.getCampaign(id)));
    }),
    crashById: new DataLoader<string, import('./types').CrashRecord>(async (ids) => {
      return Promise.all(ids.map((id) => dataSource.getCrash(id)));
    }),
    artifactById: new DataLoader<string, import('./types').ArtifactRecord>(async (ids) => {
      return Promise.all(ids.map((id) => dataSource.getArtifact(id)));
    }),
    userById: new DataLoader<string, import('./types').UserRecord>(async (ids) => {
      return Promise.all(ids.map((id) => dataSource.getUser(id)));
    }),
  };
}
