/**
 * Unit-of-work transactional write boundary for the web data layer (#2533 / HRD-073).
 *
 * Guarantees:
 * - Atomic commit: staged writes stay isolated from `SimpleQueryCache` until every
 *   operation succeeds; readers never observe partial mid-transaction state.
 * - Full rollback: any thrown error, timeout, or operation-limit breach discards
 *   all staged cache mutations and invokes compensating rollbacks for completed
 *   external write steps in strict reverse order.
 * - Bounded execution: every transaction is capped by `maxOperations` and `timeoutMs`.
 */

import type { QueryKey } from "./queryKeys";
import { queryCache, type SimpleQueryCache } from "./queryClient";

export const DEFAULT_MAX_OPERATIONS = 100;
export const MAX_ALLOWED_OPERATIONS = 1_000;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_ALLOWED_TIMEOUT_MS = 60_000;

export type TransactionErrorCode =
  | "TX_INVALID_BOUNDS"
  | "TX_LIMIT_EXCEEDED"
  | "TX_TIMEOUT"
  | "TX_ALREADY_SETTLED"
  | "TX_COMMIT_FAILED"
  | "TX_ROLLBACK_FAILED";

export class TransactionError extends Error {
  readonly code: TransactionErrorCode;
  readonly rolledBack: boolean;
  readonly rollbackErrors: readonly unknown[];

  constructor(
    message: string,
    code: TransactionErrorCode,
    options: {
      rolledBack?: boolean;
      cause?: unknown;
      rollbackErrors?: readonly unknown[];
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "TransactionError";
    this.code = code;
    this.rolledBack = options.rolledBack ?? true;
    this.rollbackErrors = Object.freeze([...(options.rollbackErrors ?? [])]);
  }
}

export interface TransactionOptions {
  /** Cache instance targeted by the unit of work (defaults to singleton `queryCache`). */
  cache?: SimpleQueryCache;
  /** Maximum number of staged or external write operations allowed in one transaction. */
  maxOperations?: number;
  /** Maximum wall-clock duration in milliseconds before the transaction aborts and rolls back. */
  timeoutMs?: number;
}

export interface TransactionalStep<T> {
  /** Human-readable step label used in diagnostics. */
  name?: string;
  /** Execute the forward mutation. */
  execute: () => Promise<T> | T;
  /** Undo the forward mutation if a subsequent step fails. */
  compensate: (result: T) => Promise<void> | void;
}

interface StagedWrite {
  key: QueryKey;
  kind: "set" | "delete";
  data?: unknown;
}

interface CompletedCompensation {
  name: string;
  compensate: () => Promise<void>;
}

function cloneValue<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") {
    return value;
  }
  return structuredClone(value);
}

function normalizeBounds(options: TransactionOptions): {
  cache: SimpleQueryCache;
  maxOperations: number;
  timeoutMs: number;
} {
  const maxOperations = options.maxOperations ?? DEFAULT_MAX_OPERATIONS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!Number.isInteger(maxOperations) || maxOperations <= 0 || maxOperations > MAX_ALLOWED_OPERATIONS) {
    throw new TransactionError(
      `Invalid maxOperations (${maxOperations}): must be an integer between 1 and ${MAX_ALLOWED_OPERATIONS}.`,
      "TX_INVALID_BOUNDS",
      { rolledBack: true },
    );
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_ALLOWED_TIMEOUT_MS) {
    throw new TransactionError(
      `Invalid timeoutMs (${timeoutMs}): must be > 0 and <= ${MAX_ALLOWED_TIMEOUT_MS}.`,
      "TX_INVALID_BOUNDS",
      { rolledBack: true },
    );
  }

  return {
    cache: options.cache ?? queryCache,
    maxOperations,
    timeoutMs,
  };
}

export class DataTransaction {
  private readonly cache: SimpleQueryCache;
  readonly maxOperations: number;
  readonly timeoutMs: number;
  private readonly staged = new Map<string, StagedWrite>();
  private readonly compensations: CompletedCompensation[] = [];
  private operationCount = 0;
  private settled: "open" | "committed" | "rolled_back" = "open";
  private timedOut = false;

  constructor(options: TransactionOptions = {}) {
    const bounds = normalizeBounds(options);
    this.cache = bounds.cache;
    this.maxOperations = bounds.maxOperations;
    this.timeoutMs = bounds.timeoutMs;
  }

  get state(): "open" | "committed" | "rolled_back" {
    return this.settled;
  }

  get operationsUsed(): number {
    return this.operationCount;
  }

  private assertOpen(): void {
    if (this.timedOut) {
      throw new TransactionError(
        `Transaction exceeded timeout budget of ${this.timeoutMs}ms.`,
        "TX_TIMEOUT",
        { rolledBack: true },
      );
    }
    if (this.settled !== "open") {
      throw new TransactionError(
        `Transaction is already ${this.settled} and cannot accept further operations.`,
        "TX_ALREADY_SETTLED",
        { rolledBack: this.settled === "rolled_back" },
      );
    }
  }

  private consumeOperation(label: string): void {
    this.assertOpen();
    if (this.operationCount >= this.maxOperations) {
      throw new TransactionError(
        `Transaction operation limit (${this.maxOperations}) exceeded while executing "${label}".`,
        "TX_LIMIT_EXCEEDED",
        { rolledBack: true },
      );
    }
    this.operationCount += 1;
  }

  private serializeKey(key: QueryKey): string {
    return JSON.stringify(key);
  }

  /**
   * Read-your-own-writes lookup: returns staged data if written within this
   * transaction, otherwise returns a cloned snapshot from the underlying cache.
   */
  get<T>(key: QueryKey): T | undefined {
    this.assertOpen();
    const keyStr = this.serializeKey(key);
    const staged = this.staged.get(keyStr);
    if (staged) {
      return staged.kind === "delete" ? undefined : cloneValue(staged.data as T);
    }
    const existing = this.cache.get<T>(key);
    return existing ? cloneValue(existing.data) : undefined;
  }

  /** Stage a cache write without exposing it externally until commit. */
  set<T>(key: QueryKey, data: T): void {
    this.consumeOperation(`set(${this.serializeKey(key)})`);
    this.staged.set(this.serializeKey(key), {
      key,
      kind: "set",
      data: cloneValue(data),
    });
  }

  /** Stage a cache deletion without exposing it externally until commit. */
  delete(key: QueryKey): void {
    this.consumeOperation(`delete(${this.serializeKey(key)})`);
    this.staged.set(this.serializeKey(key), {
      key,
      kind: "delete",
    });
  }

  /**
   * Execute an external write step and register its compensating rollback
   * action. If the transaction later fails or times out, all completed steps
   * are compensated in strict reverse order.
   */
  async execute<T>(step: TransactionalStep<T>): Promise<T> {
    const label = step.name ?? "external-step";
    this.consumeOperation(label);
    const result = await step.execute();

    // If the transaction timed out or settled while this async step was in flight,
    // immediately compensate this step and abort.
    if (this.timedOut || this.settled !== "open") {
      await step.compensate(result);
      this.assertOpen();
    }

    this.compensations.push({
      name: label,
      compensate: async () => {
        await step.compensate(result);
      },
    });
    return result;
  }

  /** @internal Mark the transaction timed out so in-flight steps abort cleanly. */
  markTimedOut(): void {
    this.timedOut = true;
  }

  /**
   * Atomically apply all staged writes to the cache. If anything fails while
   * applying the batch, restores the pre-commit snapshot and rolls back all
   * external compensations.
   */
  async commit(): Promise<void> {
    this.assertOpen();
    const snapshot = this.cache.snapshot();
    try {
      this.cache.applyBatch(
        Array.from(this.staged.values()).map((entry) =>
          entry.kind === "set"
            ? { key: entry.key, kind: "set" as const, data: cloneValue(entry.data) }
            : { key: entry.key, kind: "delete" as const },
        ),
      );
      this.staged.clear();
      this.compensations.length = 0;
      this.settled = "committed";
    } catch (error) {
      this.cache.restore(snapshot);
      await this.rollback();
      throw new TransactionError(
        `Transaction commit failed: ${error instanceof Error ? error.message : String(error)}`,
        "TX_COMMIT_FAILED",
        { rolledBack: true, cause: error },
      );
    }
  }

  /**
   * Discard all staged cache writes and execute every registered external
   * compensation in strict reverse order.
   */
  async rollback(): Promise<readonly unknown[]> {
    if (this.settled === "rolled_back") {
      return [];
    }
    this.staged.clear();
    this.settled = "rolled_back";

    const rollbackErrors: unknown[] = [];
    for (let i = this.compensations.length - 1; i >= 0; i -= 1) {
      try {
        await this.compensations[i].compensate();
      } catch (err) {
        rollbackErrors.push(err);
      }
    }
    this.compensations.length = 0;
    return rollbackErrors;
  }
}

/**
 * Run a bounded unit-of-work transaction. Commits atomically when `work`
 * resolves, or rolls back every staged write and completed external step on
 * any error, operation-limit breach, or timeout.
 */
export async function runTransaction<T>(
  work: (tx: DataTransaction) => Promise<T> | T,
  options: TransactionOptions = {},
): Promise<T> {
  const tx = new DataTransaction(options);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      tx.markTimedOut();
      reject(
        new TransactionError(
          `Transaction timed out after ${tx.timeoutMs}ms.`,
          "TX_TIMEOUT",
          { rolledBack: true },
        ),
      );
    }, tx.timeoutMs);
  });

  try {
    const result = await Promise.race([Promise.resolve().then(() => work(tx)), timeoutPromise]);
    if (tx.state === "open") {
      await tx.commit();
    }
    return result;
  } catch (error) {
    const rollbackErrors = await tx.rollback();
    if (rollbackErrors.length > 0) {
      throw new TransactionError(
        `Transaction rolled back with ${rollbackErrors.length} compensation error(s) after failure: ${
          error instanceof Error ? error.message : String(error)
        }`,
        "TX_ROLLBACK_FAILED",
        { rolledBack: false, cause: error, rollbackErrors },
      );
    }
    throw error;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
