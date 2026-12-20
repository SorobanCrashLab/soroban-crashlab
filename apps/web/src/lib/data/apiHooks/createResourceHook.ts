// Shared fetch-and-cache hook + transactional repository primitives (#2276, #2533 / HRD-073).
"use client";

import { useEffect, useState } from "react";
import { queryCache } from "../queryClient";
import type { QueryKey } from "../queryKeys";
import type { DataTransaction } from "../transaction";

export interface ResourceWriteAdapter<T> {
  put: (id: string, data: T) => Promise<T> | T;
  delete?: (id: string) => Promise<void> | void;
}

export interface TransactionalResourceRepository<T> {
  readonly basePath: string;
  key: (id: string) => QueryKey;
  read: (tx: DataTransaction, id: string) => T | undefined;
  write: (tx: DataTransaction, id: string, data: T, adapter?: ResourceWriteAdapter<T>) => Promise<T>;
  remove: (tx: DataTransaction, id: string, adapter?: ResourceWriteAdapter<T>) => Promise<void>;
}

/**
 * Create a transactional repository bound to `basePath`.
 * All reads/writes operate inside a `DataTransaction` unit-of-work so multi-record
 * mutations commit atomically or roll back completely with zero partial state.
 */
export function createTransactionalRepository<T>(
  basePath: string,
): TransactionalResourceRepository<T> {
  const key = (id: string): QueryKey => [basePath, id];

  return {
    basePath,
    key,
    read(tx: DataTransaction, id: string): T | undefined {
      return tx.get<T>(key(id));
    },
    async write(
      tx: DataTransaction,
      id: string,
      data: T,
      adapter?: ResourceWriteAdapter<T>,
    ): Promise<T> {
      const resourceKey = key(id);
      const previous = tx.get<T>(resourceKey);

      const written = adapter
        ? await tx.execute<T>({
            name: `write:${basePath}/${id}`,
            execute: () => adapter.put(id, data),
            compensate: async () => {
              if (previous !== undefined) {
                await adapter.put(id, previous);
              } else if (adapter.delete) {
                await adapter.delete(id);
              }
            },
          })
        : data;

      tx.set(resourceKey, written);
      return written;
    },
    async remove(
      tx: DataTransaction,
      id: string,
      adapter?: ResourceWriteAdapter<T>,
    ): Promise<void> {
      const resourceKey = key(id);
      const previous = tx.get<T>(resourceKey);

      if (adapter?.delete) {
        await tx.execute<void>({
          name: `delete:${basePath}/${id}`,
          execute: () => adapter.delete!(id),
          compensate: async () => {
            if (previous !== undefined) {
              await adapter.put(id, previous);
            }
          },
        });
      }

      tx.delete(resourceKey);
    },
  };
}

export function createResourceHook(basePath: string) {
  return function useResource(id: string) {
    const key: QueryKey = [basePath, id];
    const [data, setData] = useState<unknown>(() => queryCache.get(key)?.data);
    const [isLoading, setIsLoading] = useState(!data);

    useEffect(() => {
      let active = true;
      setIsLoading(true);
      fetch(`${basePath}/${id}`)
        .then((response) => response.json())
        .then((result) => {
          if (!active) return;
          queryCache.set(key, result);
          setData(result);
        })
        .finally(() => {
          if (active) setIsLoading(false);
        });
      return () => {
        active = false;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [id]);

    return { data, isLoading };
  };
}
