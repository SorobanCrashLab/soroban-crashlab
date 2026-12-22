// WIP scaffold for issue #2274 (Public Share Links & Embeddable Dashboards).
// Tokens here are NOT hashed-at-rest and there is no persistence layer yet — do not use
// this for real share links until that's implemented.
import { randomBytes } from "node:crypto";
import type { ShareAccessLog } from "./accessLog";

export type ShareEntityType = "run" | "campaign" | "dashboard" | "chart" | "report";

export type Clock = () => Date;

export function generateShareToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface ShareTokenRecord {
  token: string;
  entityType: ShareEntityType;
  entityId: string;
  expiresAt: string | null;
  revoked: boolean;
  createdAt?: string;
  revokedAt?: string | null;
}

export interface ShareTarget {
  entityType: ShareEntityType;
  entityId: string;
}

export interface CreateShareTokenInput {
  entityType: ShareEntityType;
  entityId: string;
  ttlMs?: number | null;
  expiresAt?: string | null;
}

export type ShareTokenDenialReason =
  | "not_found"
  | "revoked"
  | "expired"
  | "invalid_expiry"
  | "scope_mismatch";

export type ShareTokenValidationResult =
  | { allowed: true; record: ShareTokenRecord }
  | { allowed: false; reason: ShareTokenDenialReason };

export interface ShareTokenServiceOptions {
  clock?: Clock;
  tokenGenerator?: () => string;
  accessLog?: ShareAccessLog;
}

export interface ShareTokenService {
  createToken(input: CreateShareTokenInput): ShareTokenRecord;
  getToken(token: string): ShareTokenRecord | undefined;
  revokeToken(token: string): ShareTokenRecord | null;
  validateToken(
    token: string,
    target: ShareTarget,
    options?: { referrer?: string },
  ): ShareTokenValidationResult;
}

function cloneRecord(record: ShareTokenRecord): ShareTokenRecord {
  return { ...record };
}

function resolveExpiresAt(input: CreateShareTokenInput, now: Date): string | null {
  if (input.expiresAt !== undefined && input.ttlMs !== undefined) {
    throw new Error("Specify either expiresAt or ttlMs, not both.");
  }

  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null) {
      return null;
    }
    const parsed = Date.parse(input.expiresAt);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid expiresAt timestamp: ${input.expiresAt}`);
    }
    return new Date(parsed).toISOString();
  }

  if (input.ttlMs !== undefined) {
    if (input.ttlMs === null) {
      return null;
    }
    if (!Number.isFinite(input.ttlMs) || input.ttlMs < 0) {
      throw new Error(`Invalid ttlMs value: ${input.ttlMs}`);
    }
    return new Date(now.getTime() + input.ttlMs).toISOString();
  }

  return null;
}

export function createShareTokenService(
  options: ShareTokenServiceOptions = {},
): ShareTokenService {
  const clock: Clock = options.clock ?? (() => new Date());
  const tokenGenerator = options.tokenGenerator ?? generateShareToken;
  const accessLog = options.accessLog;
  const tokens = new Map<string, ShareTokenRecord>();

  const log = (
    token: string,
    target: ShareTarget,
    outcome: "allowed" | "denied",
    accessedAt: Date,
    reason?: ShareTokenDenialReason,
    referrer?: string,
  ): void => {
    if (!accessLog) return;
    accessLog.recordAccess({
      token,
      accessedAt: accessedAt.toISOString(),
      entityType: target.entityType,
      entityId: target.entityId,
      outcome,
      ...(reason ? { reason } : {}),
      ...(referrer !== undefined ? { referrer } : {}),
    });
  };

  return {
    createToken(input: CreateShareTokenInput): ShareTokenRecord {
      if (!input.entityId.trim()) {
        throw new Error("entityId must be non-empty.");
      }
      const now = clock();
      const expiresAt = resolveExpiresAt(input, now);
      const token = tokenGenerator();
      if (tokens.has(token)) {
        throw new Error("Share token collision detected.");
      }
      const record: ShareTokenRecord = {
        token,
        entityType: input.entityType,
        entityId: input.entityId,
        createdAt: now.toISOString(),
        expiresAt,
        revoked: false,
        revokedAt: null,
      };
      tokens.set(token, record);
      return cloneRecord(record);
    },

    getToken(token: string): ShareTokenRecord | undefined {
      const record = tokens.get(token);
      return record ? cloneRecord(record) : undefined;
    },

    revokeToken(token: string): ShareTokenRecord | null {
      const record = tokens.get(token);
      if (!record) {
        return null;
      }
      if (!record.revoked) {
        record.revoked = true;
        record.revokedAt = clock().toISOString();
      }
      return cloneRecord(record);
    },

    validateToken(
      token: string,
      target: ShareTarget,
      validationOptions: { referrer?: string } = {},
    ): ShareTokenValidationResult {
      const now = clock();
      const referrer = validationOptions.referrer;
      const record = tokens.get(token);

      if (!record) {
        log(token, target, "denied", now, "not_found", referrer);
        return { allowed: false, reason: "not_found" };
      }

      if (record.revoked) {
        log(token, target, "denied", now, "revoked", referrer);
        return { allowed: false, reason: "revoked" };
      }

      if (record.expiresAt !== null) {
        const expiresMs = Date.parse(record.expiresAt);
        if (!Number.isFinite(expiresMs)) {
          log(token, target, "denied", now, "invalid_expiry", referrer);
          return { allowed: false, reason: "invalid_expiry" };
        }
        if (now.getTime() >= expiresMs) {
          log(token, target, "denied", now, "expired", referrer);
          return { allowed: false, reason: "expired" };
        }
      }

      if (
        record.entityType !== target.entityType ||
        record.entityId !== target.entityId
      ) {
        log(token, target, "denied", now, "scope_mismatch", referrer);
        return { allowed: false, reason: "scope_mismatch" };
      }

      log(token, target, "allowed", now, undefined, referrer);
      return { allowed: true, record: cloneRecord(record) };
    },
  };
}
