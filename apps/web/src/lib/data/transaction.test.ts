import { describe, expect, it, vi } from "vitest";
import { SimpleQueryCache } from "./queryClient";
import {
  DataTransaction,
  DEFAULT_MAX_OPERATIONS,
  DEFAULT_TIMEOUT_MS,
  MAX_ALLOWED_OPERATIONS,
  MAX_ALLOWED_TIMEOUT_MS,
  runTransaction,
  TransactionError,
} from "./transaction";
import { campaignsRepository, type CampaignRecord } from "./apiHooks/campaigns";
import { crashesRepository, type CrashRecord } from "./apiHooks/crashes";

function makeInMemoryAdapter<T extends { id: string }>(
  initial: T[] = [],
  options: { failOnId?: string; delayMs?: number } = {},
) {
  const backing = new Map<string, T>(initial.map((item) => [item.id, structuredClone(item)]));
  const log: string[] = [];

  return {
    backing,
    log,
    adapter: {
      put: async (id: string, data: T): Promise<T> => {
        log.push(`put:${id}`);
        if (options.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        if (options.failOnId === id) {
          throw new Error(`Injected write failure for ${id}`);
        }
        const copy = structuredClone(data);
        backing.set(id, copy);
        return structuredClone(copy);
      },
      delete: async (id: string): Promise<void> => {
        log.push(`delete:${id}`);
        backing.delete(id);
      },
    },
  };
}

describe("data layer transactional writes (#2533)", () => {
  it("commits multi-record writes atomically across campaigns and crashes with no mid-flight visibility", async () => {
    const cache = new SimpleQueryCache();
    const campaigns = makeInMemoryAdapter<CampaignRecord>();
    const crashes = makeInMemoryAdapter<CrashRecord>();

    const campaign: CampaignRecord = {
      id: "camp-1",
      name: "Auth fuzzing",
      status: "running",
      crashIds: ["crash-1"],
    };
    const crash: CrashRecord = {
      id: "crash-1",
      campaignId: "camp-1",
      severity: "high",
      status: "triaged",
    };

    await runTransaction(
      async (tx) => {
        await campaignsRepository.write(tx, campaign.id, campaign, campaigns.adapter);
        // External cache must NOT observe partial mid-transaction writes
        expect(cache.get(campaignsRepository.key(campaign.id))).toBeUndefined();
        // Read-your-own-writes inside the transaction sees the staged record
        expect(campaignsRepository.read(tx, campaign.id)?.name).toBe("Auth fuzzing");

        await crashesRepository.write(tx, crash.id, crash, crashes.adapter);
        expect(cache.get(crashesRepository.key(crash.id))).toBeUndefined();
      },
      { cache },
    );

    // After commit, both records are atomically visible in cache and backing stores
    expect(cache.get<CampaignRecord>(campaignsRepository.key("camp-1"))?.data).toEqual(campaign);
    expect(cache.get<CrashRecord>(crashesRepository.key("crash-1"))?.data).toEqual(crash);
    expect(campaigns.backing.get("camp-1")).toEqual(campaign);
    expect(crashes.backing.get("crash-1")).toEqual(crash);
  });

  it("rolls back completely with zero partial state when a later write fails (failure injection)", async () => {
    const cache = new SimpleQueryCache();
    const initialCampaign: CampaignRecord = {
      id: "camp-1",
      name: "Original name",
      status: "active",
      crashIds: [],
    };
    const initialCrash1: CrashRecord = {
      id: "crash-1",
      campaignId: "camp-1",
      severity: "medium",
      status: "open",
    };

    cache.set(campaignsRepository.key("camp-1"), structuredClone(initialCampaign));
    cache.set(crashesRepository.key("crash-1"), structuredClone(initialCrash1));

    const campaigns = makeInMemoryAdapter<CampaignRecord>([initialCampaign]);
    const crashes = makeInMemoryAdapter<CrashRecord>([initialCrash1], {
      failOnId: "crash-2", // Inject failure on the 3rd write
    });

    await expect(
      runTransaction(
        async (tx) => {
          // 1. Update existing campaign
          await campaignsRepository.write(
            tx,
            "camp-1",
            { ...initialCampaign, name: "Mutated name", crashIds: ["crash-1", "crash-2"] },
            campaigns.adapter,
          );
          // 2. Update existing crash-1
          await crashesRepository.write(
            tx,
            "crash-1",
            { ...initialCrash1, status: "resolved" },
            crashes.adapter,
          );
          // 3. Create crash-2 -> injected failure!
          await crashesRepository.write(
            tx,
            "crash-2",
            { id: "crash-2", campaignId: "camp-1", severity: "critical", status: "open" },
            crashes.adapter,
          );
        },
        { cache },
      ),
    ).rejects.toThrow("Injected write failure for crash-2");

    // Zero partial state in cache OR backing adapters
    expect(cache.get<CampaignRecord>(campaignsRepository.key("camp-1"))?.data).toEqual(initialCampaign);
    expect(cache.get<CrashRecord>(crashesRepository.key("crash-1"))?.data).toEqual(initialCrash1);
    expect(cache.get(crashesRepository.key("crash-2"))).toBeUndefined();

    expect(campaigns.backing.get("camp-1")).toEqual(initialCampaign);
    expect(crashes.backing.get("crash-1")).toEqual(initialCrash1);
    expect(crashes.backing.has("crash-2")).toBe(false);
  });

  it("executes compensating rollbacks in strict reverse order", async () => {
    const cache = new SimpleQueryCache();
    const order: string[] = [];

    await expect(
      runTransaction(
        async (tx) => {
          await tx.execute({
            name: "step-1",
            execute: () => {
              order.push("exec:1");
              return "r1";
            },
            compensate: () => {
              order.push("undo:1");
            },
          });
          await tx.execute({
            name: "step-2",
            execute: () => {
              order.push("exec:2");
              return "r2";
            },
            compensate: () => {
              order.push("undo:2");
            },
          });
          throw new Error("boom on step-3");
        },
        { cache },
      ),
    ).rejects.toThrow("boom on step-3");

    expect(order).toEqual(["exec:1", "exec:2", "undo:2", "undo:1"]);
  });

  it("enforces bounded operation limits and rolls back prior operations on breach", async () => {
    const cache = new SimpleQueryCache();
    const compensated: string[] = [];

    expect(DEFAULT_MAX_OPERATIONS).toBeGreaterThan(0);
    expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);

    await expect(
      runTransaction(
        async (tx) => {
          await tx.execute({
            name: "op-1",
            execute: () => "ok",
            compensate: () => {
              compensated.push("op-1");
            },
          });
          tx.set(["k", "1"], { v: 1 }); // op 2
          tx.set(["k", "2"], { v: 2 }); // op 3 -> exceeds maxOperations=2
        },
        { cache, maxOperations: 2 },
      ),
    ).rejects.toMatchObject({
      name: "TransactionError",
      code: "TX_LIMIT_EXCEEDED",
      rolledBack: true,
    });

    expect(compensated).toEqual(["op-1"]);
    expect(cache.get(["k", "1"])).toBeUndefined();
    expect(cache.get(["k", "2"])).toBeUndefined();
  });

  it("enforces bounded transaction timeouts and rolls back prior steps", async () => {
    vi.useFakeTimers();
    try {
      const cache = new SimpleQueryCache();
      const compensated: string[] = [];

      const txPromise = runTransaction(
        async (tx) => {
          await tx.execute({
            name: "fast-step",
            execute: () => "done",
            compensate: () => {
              compensated.push("fast-step");
            },
          });
          tx.set(["k", "staged"], { temp: true });
          // Simulate hung I/O exceeding timeoutMs
          await new Promise(() => {});
        },
        { cache, timeoutMs: 500 },
      );

      const assertion = expect(txPromise).rejects.toMatchObject({
        name: "TransactionError",
        code: "TX_TIMEOUT",
        rolledBack: true,
      });

      await vi.advanceTimersByTimeAsync(500);
      await assertion;

      expect(compensated).toEqual(["fast-step"]);
      expect(cache.get(["k", "staged"])).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects invalid transaction bounds and prevents writes on settled transactions", async () => {
    expect(() => new DataTransaction({ maxOperations: 0 })).toThrow(TransactionError);
    expect(() => new DataTransaction({ maxOperations: MAX_ALLOWED_OPERATIONS + 1 })).toThrow(
      TransactionError,
    );
    expect(() => new DataTransaction({ timeoutMs: 0 })).toThrow(TransactionError);
    expect(() => new DataTransaction({ timeoutMs: MAX_ALLOWED_TIMEOUT_MS + 1 })).toThrow(
      TransactionError,
    );

    const cache = new SimpleQueryCache();
    const tx = new DataTransaction({ cache });
    tx.set(["a"], 1);
    await tx.commit();
    expect(() => tx.set(["b"], 2)).toThrow(TransactionError);
    expect(() => tx.set(["b"], 2)).toThrow(/already committed/);
  });

  it("runs remaining compensators even when one compensator throws and reports TX_ROLLBACK_FAILED", async () => {
    const cache = new SimpleQueryCache();
    const order: string[] = [];

    await expect(
      runTransaction(
        async (tx) => {
          await tx.execute({
            name: "s1",
            execute: () => 1,
            compensate: () => {
              order.push("undo:s1");
            },
          });
          await tx.execute({
            name: "s2",
            execute: () => 2,
            compensate: () => {
              order.push("undo:s2-throws");
              throw new Error("compensation failure");
            },
          });
          throw new Error("primary failure");
        },
        { cache },
      ),
    ).rejects.toMatchObject({
      name: "TransactionError",
      code: "TX_ROLLBACK_FAILED",
      rolledBack: false,
    });

    expect(order).toEqual(["undo:s2-throws", "undo:s1"]);
  });
});
