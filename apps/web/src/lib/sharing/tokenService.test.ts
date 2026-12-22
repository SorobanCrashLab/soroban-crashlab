import { afterEach, describe, expect, it } from "vitest";
import {
  clearAccessLog,
  createAccessLog,
  getAccessLog,
  recordAccess,
} from "./accessLog";
import { applyRedaction } from "./redaction";
import {
  createShareTokenService,
  generateShareToken,
  type ShareEntityType,
} from "./tokenService";

function createFixedClock(iso: string) {
  let currentMs = Date.parse(iso);
  return {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
    setIso: (nextIso: string) => {
      currentMs = Date.parse(nextIso);
    },
  };
}

describe("share token lifecycle", () => {
  afterEach(() => {
    clearAccessLog();
  });

  describe("creation", () => {
    it("generates opaque URL-safe tokens with distinct values", () => {
      const a = generateShareToken();
      const b = generateShareToken();
      expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(a).not.toBe(b);
    });

    it("creates a narrowly scoped token stamped by the fixed clock", () => {
      const clock = createFixedClock("2026-01-10T12:00:00.000Z");
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => "tok-report-1",
      });

      const created = service.createToken({
        entityType: "report",
        entityId: "report-1",
        ttlMs: 60_000,
      });

      expect(created).toEqual({
        token: "tok-report-1",
        entityType: "report",
        entityId: "report-1",
        createdAt: "2026-01-10T12:00:00.000Z",
        expiresAt: "2026-01-10T12:01:00.000Z",
        revoked: false,
        revokedAt: null,
      });
    });

    it("rejects invalid TTL, invalid expiresAt, conflicting expiry inputs, and empty entityId", () => {
      const clock = createFixedClock("2026-01-10T12:00:00.000Z");
      const service = createShareTokenService({ clock: clock.now });

      expect(() =>
        service.createToken({ entityType: "report", entityId: "   " }),
      ).toThrow(/entityId/i);

      expect(() =>
        service.createToken({ entityType: "report", entityId: "r-1", ttlMs: -1 }),
      ).toThrow(/ttlMs/i);

      expect(() =>
        service.createToken({
          entityType: "report",
          entityId: "r-1",
          ttlMs: Number.NaN,
        }),
      ).toThrow(/ttlMs/i);

      expect(() =>
        service.createToken({
          entityType: "report",
          entityId: "r-1",
          expiresAt: "not-a-date",
        }),
      ).toThrow(/expiresAt/i);

      expect(() =>
        service.createToken({
          entityType: "report",
          entityId: "r-1",
          ttlMs: 1_000,
          expiresAt: "2026-01-10T12:00:01.000Z",
        }),
      ).toThrow(/not both/i);
    });

    it("returns defensive copies so callers cannot mutate token scope, expiry, or revocation", () => {
      const clock = createFixedClock("2026-01-10T12:00:00.000Z");
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => "tok-immutable",
      });

      const created = service.createToken({
        entityType: "report",
        entityId: "report-1",
        ttlMs: 10_000,
      });
      created.entityId = "report-2";
      created.expiresAt = null;
      created.revoked = true;

      const stored = service.getToken("tok-immutable");
      expect(stored?.entityId).toBe("report-1");
      expect(stored?.expiresAt).toBe("2026-01-10T12:00:10.000Z");
      expect(stored?.revoked).toBe(false);

      expect(
        service.validateToken("tok-immutable", {
          entityType: "report",
          entityId: "report-2",
        }),
      ).toEqual({ allowed: false, reason: "scope_mismatch" });
    });
  });

  describe("expiry enforcement with fixed clock time travel", () => {
    it("allows access 1ms before expiry and denies at and after the exact expiry boundary", () => {
      const clock = createFixedClock("2026-02-01T00:00:00.000Z");
      const accessLog = createAccessLog();
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => "tok-expiring",
        accessLog,
      });

      const target = { entityType: "report" as const, entityId: "report-42" };
      service.createToken({ ...target, ttlMs: 5_000 });

      // t = 4999ms: still valid
      clock.advanceMs(4_999);
      expect(service.validateToken("tok-expiring", target).allowed).toBe(true);

      // t = 5000ms: exact boundary -> expired
      clock.advanceMs(1);
      expect(service.validateToken("tok-expiring", target)).toEqual({
        allowed: false,
        reason: "expired",
      });

      // t = 65000ms: remains expired
      clock.advanceMs(60_000);
      expect(service.validateToken("tok-expiring", target)).toEqual({
        allowed: false,
        reason: "expired",
      });

      expect(accessLog.getAccessLog("tok-expiring")).toEqual([
        {
          token: "tok-expiring",
          accessedAt: "2026-02-01T00:00:04.999Z",
          entityType: "report",
          entityId: "report-42",
          outcome: "allowed",
        },
        {
          token: "tok-expiring",
          accessedAt: "2026-02-01T00:00:05.000Z",
          entityType: "report",
          entityId: "report-42",
          outcome: "denied",
          reason: "expired",
        },
        {
          token: "tok-expiring",
          accessedAt: "2026-02-01T00:01:05.000Z",
          entityType: "report",
          entityId: "report-42",
          outcome: "denied",
          reason: "expired",
        },
      ]);
    });

    it("supports explicit ISO expiresAt and isolates expiry across tokens", () => {
      const clock = createFixedClock("2026-03-01T10:00:00.000Z");
      let seq = 0;
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => `tok-${++seq}`,
      });

      const shortLived = service.createToken({
        entityType: "report",
        entityId: "r-short",
        expiresAt: "2026-03-01T10:05:00.000Z",
      });
      const longLived = service.createToken({
        entityType: "report",
        entityId: "r-long",
        expiresAt: "2026-03-01T11:00:00.000Z",
      });

      clock.setIso("2026-03-01T10:10:00.000Z");
      expect(
        service.validateToken(shortLived.token, {
          entityType: "report",
          entityId: "r-short",
        }),
      ).toEqual({ allowed: false, reason: "expired" });
      expect(
        service.validateToken(longLived.token, {
          entityType: "report",
          entityId: "r-long",
        }).allowed,
      ).toBe(true);
    });

    it("keeps non-expiring tokens valid until revoked", () => {
      const clock = createFixedClock("2026-01-01T00:00:00.000Z");
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => "tok-forever",
      });
      const target = { entityType: "report" as const, entityId: "r-perm" };
      service.createToken({ ...target, expiresAt: null });

      clock.setIso("2030-01-01T00:00:00.000Z");
      expect(service.validateToken("tok-forever", target).allowed).toBe(true);
    });
  });

  describe("revocation", () => {
    it("revokes immediately with no grace period and preserves first revokedAt", () => {
      const clock = createFixedClock("2026-04-01T09:00:00.000Z");
      const accessLog = createAccessLog();
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => "tok-revoke-me",
        accessLog,
      });

      const target = { entityType: "report" as const, entityId: "report-9" };
      service.createToken({ ...target, ttlMs: 3_600_000 });

      expect(service.validateToken("tok-revoke-me", target).allowed).toBe(true);

      clock.advanceMs(1_000);
      const revoked = service.revokeToken("tok-revoke-me");
      expect(revoked?.revoked).toBe(true);
      expect(revoked?.revokedAt).toBe("2026-04-01T09:00:01.000Z");

      // Immediate denial at the exact same timestamp.
      expect(
        service.validateToken("tok-revoke-me", target, {
          referrer: "https://example.test/embed",
        }),
      ).toEqual({ allowed: false, reason: "revoked" });

      // Idempotent second revoke keeps original revokedAt.
      clock.advanceMs(30_000);
      const revokedAgain = service.revokeToken("tok-revoke-me");
      expect(revokedAgain?.revokedAt).toBe("2026-04-01T09:00:01.000Z");

      // Revocation precedes expiry and cross-report scope checks.
      clock.advanceMs(7_200_000);
      expect(
        service.validateToken("tok-revoke-me", {
          entityType: "report",
          entityId: "other-report",
        }),
      ).toEqual({ allowed: false, reason: "revoked" });

      const events = accessLog.getAccessLog("tok-revoke-me");
      expect(events[1]).toEqual({
        token: "tok-revoke-me",
        accessedAt: "2026-04-01T09:00:01.000Z",
        entityType: "report",
        entityId: "report-9",
        outcome: "denied",
        reason: "revoked",
        referrer: "https://example.test/embed",
      });
    });

    it("returns null when revoking an unknown token and does not affect sibling tokens", () => {
      const clock = createFixedClock("2026-04-01T09:00:00.000Z");
      let seq = 0;
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => `tok-sibling-${++seq}`,
      });

      const a = service.createToken({ entityType: "report", entityId: "r-a" });
      const b = service.createToken({ entityType: "report", entityId: "r-b" });

      expect(service.revokeToken("does-not-exist")).toBeNull();
      service.revokeToken(a.token);

      expect(
        service.validateToken(a.token, { entityType: "report", entityId: "r-a" }),
      ).toEqual({ allowed: false, reason: "revoked" });
      expect(
        service.validateToken(b.token, { entityType: "report", entityId: "r-b" })
          .allowed,
      ).toBe(true);
    });
  });

  describe("narrow scope and cross-report isolation", () => {
    it("denies cross-report and cross-entity-type access attempts and logs them", () => {
      const clock = createFixedClock("2026-05-01T08:00:00.000Z");
      const accessLog = createAccessLog();
      const service = createShareTokenService({
        clock: clock.now,
        tokenGenerator: () => "tok-scoped",
        accessLog,
      });

      service.createToken({
        entityType: "report",
        entityId: "report-alpha",
        ttlMs: 60_000,
      });

      expect(
        service.validateToken("tok-scoped", {
          entityType: "report",
          entityId: "report-alpha",
        }).allowed,
      ).toBe(true);

      // Cross-report attempt with same entityType
      expect(
        service.validateToken("tok-scoped", {
          entityType: "report",
          entityId: "report-beta",
        }),
      ).toEqual({ allowed: false, reason: "scope_mismatch" });

      // Cross-entity-type attempts with the exact same entityId
      const otherTypes: ShareEntityType[] = [
        "run",
        "campaign",
        "dashboard",
        "chart",
      ];
      for (const entityType of otherTypes) {
        expect(
          service.validateToken("tok-scoped", {
            entityType,
            entityId: "report-alpha",
          }),
        ).toEqual({ allowed: false, reason: "scope_mismatch" });
      }

      // Unknown token attempt
      expect(
        service.validateToken("tok-unknown", {
          entityType: "report",
          entityId: "report-alpha",
        }),
      ).toEqual({ allowed: false, reason: "not_found" });

      const denied = accessLog
        .getAccessLog("tok-scoped")
        .filter((event) => event.outcome === "denied");
      expect(denied).toHaveLength(5);
      expect(denied[0].entityId).toBe("report-beta");
      expect(denied.every((event) => event.reason === "scope_mismatch")).toBe(
        true,
      );
    });
  });

  describe("access log and redaction helpers", () => {
    it("isolates module-level access log entries by token and returns copies", () => {
      recordAccess({
        token: "tok-1",
        accessedAt: "2026-05-01T10:00:00.000Z",
        referrer: "https://a.test",
      });
      recordAccess({
        token: "tok-2",
        accessedAt: "2026-05-01T10:00:01.000Z",
      });

      const log1 = getAccessLog("tok-1");
      expect(log1).toHaveLength(1);
      log1[0].referrer = "tampered";
      expect(getAccessLog("tok-1")[0].referrer).toBe("https://a.test");
      expect(getAccessLog("tok-2")).toHaveLength(1);
    });

    it("redacts denied fields from shared report payloads", () => {
      const redacted = applyRedaction(
        {
          reportId: "report-alpha",
          summary: "ok",
          internalNotes: "sensitive",
          operatorEmail: "ops@example.test",
        },
        {
          id: "public-report",
          name: "Public report",
          deniedFields: ["internalNotes", "operatorEmail"],
        },
      );

      expect(redacted).toEqual({
        reportId: "report-alpha",
        summary: "ok",
      });
    });
  });
});
