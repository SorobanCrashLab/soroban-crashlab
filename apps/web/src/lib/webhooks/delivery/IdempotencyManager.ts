/**
 * Exactly-once webhook delivery bookkeeping (#2200).
 *
 * The delivery worker is at-least-once: a crash between "receiver processed
 * the request" and "we recorded success" replays the same event. To make the
 * observable delivery exactly-once we derive a stable idempotency key from
 * the endpoint and the canonical payload, persist the delivery state, and
 * require an explicit receiver acknowledgement tied to a per-delivery token.
 *
 * State machine:
 *
 *   (none) --reserve--> in-flight --markDelivered--> delivered --acknowledge--> acknowledged
 *                          |                              |
 *                          +--releaseForRetry--> pending <-+ (operator replay)
 *
 * A duplicate `reserve()` while a record is in-flight, delivered, or
 * acknowledged is rejected, so two workers cannot deliver the same event
 * concurrently.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export type IdempotencyStatus = 'pending' | 'in-flight' | 'delivered' | 'acknowledged';

export interface IdempotencyRecord {
  key: string;
  endpoint: string;
  eventType: string;
  status: IdempotencyStatus;
  attempts: number;
  createdAt: string;
  deliveredAt?: string;
  acknowledgedAt?: string;
  ackToken?: string;
  lastStatusCode?: number;
}

export interface IdempotencyGateway {
  load(): IdempotencyRecord[];
  save(records: readonly IdempotencyRecord[]): void;
}

export function createInMemoryIdempotencyGateway(
  seed: readonly IdempotencyRecord[] = [],
): IdempotencyGateway {
  let records = [...seed];
  return {
    load: () => records.map((record) => ({ ...record })),
    save: (next) => {
      records = next.map((record) => ({ ...record }));
    },
  };
}

/**
 * Deterministic JSON serialisation: object keys are sorted recursively so
 * `{a:1,b:2}` and `{b:2,a:1}` hash to the same idempotency key.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${canonicalJson(entryValue)}`)
    .join(',')}}`;
}

/** SHA-256 of canonical payload + endpoint, hex encoded. */
export function deriveIdempotencyKey(endpoint: string, payload: unknown): string {
  const digest = createHash('sha256')
    .update(canonicalJson(payload))
    .update('\n')
    .update(endpoint.trim())
    .digest('hex');
  return `whk_${digest}`;
}

export interface ReserveInput {
  endpoint: string;
  eventType: string;
  payload: unknown;
  now?: Date;
}

export type ReserveResult =
  | { acquired: true; record: IdempotencyRecord }
  | {
      acquired: false;
      reason: 'already-in-flight' | 'already-delivered' | 'already-acknowledged';
      record: IdempotencyRecord;
    };

export class IdempotencyManager {
  private readonly gateway: IdempotencyGateway;
  private readonly tokenFactory: () => string;

  constructor(
    gateway: IdempotencyGateway = createInMemoryIdempotencyGateway(),
    tokenFactory: () => string = () => randomBytes(24).toString('hex'),
  ) {
    this.gateway = gateway;
    this.tokenFactory = tokenFactory;
  }

  private loadMap(): Map<string, IdempotencyRecord> {
    return new Map(this.gateway.load().map((record) => [record.key, record]));
  }

  private persist(records: Map<string, IdempotencyRecord>): void {
    this.gateway.save(Array.from(records.values()));
  }

  get(key: string): IdempotencyRecord | undefined {
    return this.loadMap().get(key);
  }

  /** Claim delivery of an event. Duplicate claims are rejected with a reason. */
  reserve(input: ReserveInput): ReserveResult {
    const key = deriveIdempotencyKey(input.endpoint, input.payload);
    const records = this.loadMap();
    const existing = records.get(key);

    if (existing) {
      if (existing.status === 'in-flight') {
        return { acquired: false, reason: 'already-in-flight', record: existing };
      }
      if (existing.status === 'delivered') {
        return { acquired: false, reason: 'already-delivered', record: existing };
      }
      if (existing.status === 'acknowledged') {
        return { acquired: false, reason: 'already-acknowledged', record: existing };
      }
    }

    const now = (input.now ?? new Date()).toISOString();
    const record: IdempotencyRecord = {
      key,
      endpoint: input.endpoint.trim(),
      eventType: input.eventType,
      status: 'in-flight',
      attempts: (existing?.attempts ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      deliveredAt: existing?.deliveredAt,
      acknowledgedAt: existing?.acknowledgedAt,
      ackToken: existing?.ackToken,
      lastStatusCode: existing?.lastStatusCode,
    };
    records.set(key, record);
    this.persist(records);
    return { acquired: true, record };
  }

  /** Record the outcome of one network attempt without changing delivery state. */
  recordAttempt(key: string, statusCode?: number): IdempotencyRecord | undefined {
    const records = this.loadMap();
    const record = records.get(key);
    if (!record) return undefined;
    const updated: IdempotencyRecord = { ...record, lastStatusCode: statusCode };
    records.set(key, updated);
    this.persist(records);
    return updated;
  }

  /**
   * Mark an in-flight delivery as delivered and mint the acknowledgment token
   * the receiver echoes back. Returns the updated record (undefined if the
   * key is unknown or no longer in-flight).
   */
  markDelivered(key: string, now: Date = new Date()): IdempotencyRecord | undefined {
    const records = this.loadMap();
    const record = records.get(key);
    if (!record || record.status !== 'in-flight') return undefined;
    const updated: IdempotencyRecord = {
      ...record,
      status: 'delivered',
      deliveredAt: now.toISOString(),
      ackToken: this.tokenFactory(),
    };
    records.set(key, updated);
    this.persist(records);
    return updated;
  }

  /**
   * Release an in-flight record after a retryable failure so a later
   * scheduled retry can claim it again. This is intentionally *not* allowed
   * once the delivery succeeded, because re-delivering a delivered event is
   * exactly the duplicate we are preventing.
   */
  releaseForRetry(key: string): IdempotencyRecord | undefined {
    const records = this.loadMap();
    const record = records.get(key);
    if (!record || record.status !== 'in-flight') return undefined;
    const updated: IdempotencyRecord = { ...record, status: 'pending' };
    records.set(key, updated);
    this.persist(records);
    return updated;
  }

  /**
   * Receiver acknowledgement. Constant-time token comparison. Acknowledging
   * an already-acknowledged delivery is idempotent and returns true.
   */
  acknowledge(key: string, token: string, now: Date = new Date()): boolean {
    const records = this.loadMap();
    const record = records.get(key);
    if (!record || !record.ackToken) return false;
    const expected = Buffer.from(record.ackToken, 'utf8');
    const provided = Buffer.from(token, 'utf8');
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return false;
    }
    if (record.status === 'acknowledged') return true;
    if (record.status !== 'delivered') return false;
    records.set(key, {
      ...record,
      status: 'acknowledged',
      acknowledgedAt: now.toISOString(),
    });
    this.persist(records);
    return true;
  }

  /** Operator-initiated replay of a delayed delivery that never succeeded. */
  reopenForReplay(key: string): IdempotencyRecord | undefined {
    const records = this.loadMap();
    const record = records.get(key);
    if (!record) return undefined;
    if (record.status === 'delivered' || record.status === 'acknowledged') return undefined;
    const updated: IdempotencyRecord = { ...record, status: 'pending' };
    records.set(key, updated);
    this.persist(records);
    return updated;
  }
}
