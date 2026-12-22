/**
 * Tenant provisioning saga rollback and compensation suite (#2614 / HRD-154).
 *
 * Uses a fake orchestrator to inject failures at every saga step (as well as
 * partial mid-step storage failures) and asserts zero partial tenant state,
 * ordered compensation logging, and retry safety.
 */

import { describe, expect, it } from 'vitest';
import type { AuditEntryInput } from '../audit/audit-log';
import { runBackfill, type BackfillStore } from './backfill';
import { createMutableMembershipDirectory } from './membership-runtime';
import {
  provisionTenant,
  ProvisioningSagaError,
  type ProvisioningOrchestrator,
  type ProvisioningResult,
  type ProvisioningStepName,
} from './provisioning';
import { createMapBackend, ScopedRepository, type KeyValueBackend } from './scoped-repository';
import { newTenantId, systemTenantScope } from './tenant-scope';

interface ConfigRecord {
  name: string;
  tier: string;
}

class FakeProvisioningOrchestrator implements ProvisioningOrchestrator {
  readonly executedSteps: ProvisioningStepName[] = [];
  readonly compensatedSteps: ProvisioningStepName[] = [];
  private readonly failAtStep?: ProvisioningStepName;
  private readonly failPhase: 'before' | 'after';
  private readonly failCompensationAt?: ProvisioningStepName;

  constructor(options?: {
    failAtStep?: ProvisioningStepName;
    failPhase?: 'before' | 'after';
    failCompensationAt?: ProvisioningStepName;
  }) {
    this.failAtStep = options?.failAtStep;
    this.failPhase = options?.failPhase ?? 'before';
    this.failCompensationAt = options?.failCompensationAt;
  }

  runStep<R>(step: ProvisioningStepName, execute: () => R): R {
    this.executedSteps.push(step);
    if (this.failAtStep === step && this.failPhase === 'before') {
      throw new Error(`injected failure before ${step}`);
    }
    const result = execute();
    if (this.failAtStep === step && this.failPhase === 'after') {
      throw new Error(`injected failure after ${step}`);
    }
    return result;
  }

  compensateStep(step: ProvisioningStepName, compensate: () => void): void {
    this.compensatedSteps.push(step);
    if (this.failCompensationAt === step) {
      throw new Error(`injected compensation failure at ${step}`);
    }
    compensate();
  }
}

function createHarness() {
  const orgId = newTenantId('org');
  const projectId = newTenantId('prj');
  const principal = 'github:tenant-owner';
  const scopeRegistry = new Set<string>();
  const idempotencyLedger = new Map<string, ProvisioningResult>();
  const directory = createMutableMembershipDirectory();
  const backingMap = new Map<string, ConfigRecord & { id: string }>();
  const repository = new ScopedRepository<ConfigRecord>({
    collection: 'cfg',
    backend: createMapBackend(backingMap),
  });

  const legacyData = new Map<string, unknown>([
    ['run:run-101', { id: 'run-101', status: 'completed' }],
    ['artifact:seed-1.bin', { id: 'seed-1', size: 256 }],
    ['rbac:role:github:tenant-owner', { role: 'maintainer' }],
  ]);
  const legacyStore: BackfillStore = {
    get: (k) => legacyData.get(k),
    set: (k, v) => void legacyData.set(k, v),
    delete: (k) => legacyData.delete(k),
    keys: () => legacyData.keys(),
  };

  const audits: AuditEntryInput[] = [];
  const audit = (entry: AuditEntryInput) => {
    audits.push(entry);
  };

  const seedRecords = [
    { id: newTenantId('cfg'), data: { name: 'default-policy', tier: 'pro' } },
    { id: newTenantId('cfg'), data: { name: 'retention-policy', tier: 'pro' } },
  ];

  return {
    orgId,
    projectId,
    principal,
    scopeRegistry,
    idempotencyLedger,
    directory,
    backingMap,
    repository,
    legacyData,
    legacyStore,
    audits,
    audit,
    seedRecords,
  };
}

describe('tenant provisioning saga and compensation (HRD-154)', () => {
  const ALL_STEPS: ProvisioningStepName[] = [
    'allocate_scope',
    'provision_membership',
    'seed_repository',
    'run_backfill',
    'finalize_provisioning',
  ];

  it.each(ALL_STEPS)(
    'compensates cleanly with zero partial state when failure is injected before %s',
    (failStep) => {
      const h = createHarness();
      const initialLegacy = new Map(h.legacyData);
      const orchestrator = new FakeProvisioningOrchestrator({
        failAtStep: failStep,
        failPhase: 'before',
      });

      let caught: ProvisioningSagaError | null = null;
      try {
        provisionTenant({
          orgId: h.orgId,
          projectId: h.projectId,
          principal: h.principal,
          role: 'maintainer',
          idempotencyKey: `prov-${failStep}`,
          directory: h.directory,
          repository: h.repository,
          seedRecords: h.seedRecords,
          scopeRegistry: h.scopeRegistry,
          idempotencyLedger: h.idempotencyLedger,
          backfill: { store: h.legacyStore, tenantOwnedPrefixes: ['run:', 'artifact:'] },
          audit: h.audit,
          orchestrator,
        });
      } catch (err) {
        caught = err as ProvisioningSagaError;
      }

      expect(caught).toBeInstanceOf(ProvisioningSagaError);
      expect(caught!.failedStep).toBe(failStep);

      // Zero partial tenant state across every resource store.
      expect(h.scopeRegistry.size).toBe(0);
      expect(h.directory.listMemberships()).toEqual([]);
      expect(h.backingMap.size).toBe(0);
      expect(new Map(h.legacyData)).toEqual(initialLegacy);
      expect(h.idempotencyLedger.size).toBe(0);

      // Reverse compensation order matches completed prior steps.
      const stepIndex = ALL_STEPS.indexOf(failStep);
      const expectedCompensated = ALL_STEPS.slice(0, stepIndex).reverse();
      expect(orchestrator.compensatedSteps).toEqual(expectedCompensated);
      expect(caught!.compensations.map((c) => c.step)).toEqual(expectedCompensated);
      expect(caught!.compensations.every((c) => c.status === 'compensated')).toBe(true);

      // Failure and every compensation step are logged in the audit sink.
      const failedAudits = h.audits.filter((a) => a.action === 'tenant.provision.failed');
      const compAudits = h.audits.filter((a) => a.action === 'tenant.provision.compensated');
      expect(failedAudits).toHaveLength(1);
      expect(compAudits.map((a) => a.metadata?.step)).toEqual(expectedCompensated);
    },
  );

  it('rolls back partial writes when a failure is injected mid-way through seed_repository', () => {
    const h = createHarness();
    const rawMap = new Map<string, ConfigRecord & { id: string }>();
    let writeCount = 0;

    const flakyBackend: KeyValueBackend<ConfigRecord & { id: string }> = {
      get: (k) => rawMap.get(k),
      set: (k, v) => {
        writeCount += 1;
        if (writeCount === 2) {
          throw new Error('simulated KV write failure on second seed record');
        }
        rawMap.set(k, v);
      },
      delete: (k) => rawMap.delete(k),
      keys: () => rawMap.keys(),
    };
    const repo = new ScopedRepository<ConfigRecord>({ collection: 'cfg', backend: flakyBackend });
    const orchestrator = new FakeProvisioningOrchestrator();

    expect(() =>
      provisionTenant({
        orgId: h.orgId,
        projectId: h.projectId,
        principal: h.principal,
        role: 'maintainer',
        idempotencyKey: 'prov-mid-seed',
        directory: h.directory,
        repository: repo,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        audit: h.audit,
        orchestrator,
      }),
    ).toThrow(ProvisioningSagaError);

    expect(rawMap.size).toBe(0);
    expect(h.directory.listMemberships()).toEqual([]);
    expect(h.scopeRegistry.size).toBe(0);
    expect(orchestrator.compensatedSteps).toEqual(['seed_repository', 'provision_membership', 'allocate_scope']);
  });

  it('rolls back partial backfill moves atomically when store fails mid-backfill', () => {
    const h = createHarness();
    const original = new Map(h.legacyData);
    let setCalls = 0;

    const flakyStore: BackfillStore = {
      get: (k) => h.legacyData.get(k),
      set: (k, v) => {
        setCalls += 1;
        if (setCalls === 2) {
          throw new Error('disk full during backfill');
        }
        h.legacyData.set(k, v);
      },
      delete: (k) => h.legacyData.delete(k),
      keys: () => h.legacyData.keys(),
    };

    expect(() =>
      runBackfill(flakyStore, {
        tenantOwnedPrefixes: ['run:', 'artifact:'],
        dryRun: false,
        orgId: h.orgId,
        projectId: h.projectId,
      }),
    ).toThrow('disk full during backfill');

    // First key move was reverted cleanly; no partial migration left behind.
    expect(new Map(h.legacyData)).toEqual(original);
  });

  it('preserves pre-existing tenant records and memberships when compensating a failed saga', () => {
    const h = createHarness();
    const existingScope = systemTenantScope(h.orgId, h.projectId);
    h.scopeRegistry.add(`${h.orgId}/${h.projectId}`);
    h.directory.provisionMembership({
      principal: h.principal,
      orgId: h.orgId,
      projects: [h.projectId],
      role: 'maintainer',
    });
    const preExisting = h.repository.upsert(existingScope, newTenantId('cfg'), {
      name: 'pre-existing',
      tier: 'enterprise',
    }).record;

    const orchestrator = new FakeProvisioningOrchestrator({
      failAtStep: 'finalize_provisioning',
      failPhase: 'before',
    });

    expect(() =>
      provisionTenant({
        orgId: h.orgId,
        projectId: h.projectId,
        principal: h.principal,
        role: 'maintainer',
        idempotencyKey: 'prov-preserve-existing',
        directory: h.directory,
        repository: h.repository,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        audit: h.audit,
        orchestrator,
      }),
    ).toThrow(ProvisioningSagaError);

    expect(h.scopeRegistry.has(`${h.orgId}/${h.projectId}`)).toBe(true);
    expect(h.directory.membershipsFor(h.principal)).toHaveLength(1);
    expect(h.repository.list(existingScope)).toEqual([preExisting]);
  });

  it('continues compensating remaining steps and logs failure when a compensation step throws', () => {
    const h = createHarness();
    const orchestrator = new FakeProvisioningOrchestrator({
      failAtStep: 'finalize_provisioning',
      failPhase: 'before',
      failCompensationAt: 'seed_repository',
    });

    let caught: ProvisioningSagaError | null = null;
    try {
      provisionTenant({
        orgId: h.orgId,
        projectId: h.projectId,
        principal: h.principal,
        role: 'maintainer',
        idempotencyKey: 'prov-comp-err',
        directory: h.directory,
        repository: h.repository,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        backfill: { store: h.legacyStore, tenantOwnedPrefixes: ['run:', 'artifact:'] },
        audit: h.audit,
        orchestrator,
      });
    } catch (err) {
      caught = err as ProvisioningSagaError;
    }

    expect(caught).not.toBeNull();
    expect(caught!.compensations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ step: 'run_backfill', status: 'compensated' }),
        expect.objectContaining({
          step: 'seed_repository',
          status: 'compensation_failed',
          error: 'injected compensation failure at seed_repository',
        }),
        expect.objectContaining({ step: 'provision_membership', status: 'compensated' }),
        expect.objectContaining({ step: 'allocate_scope', status: 'compensated' }),
      ]),
    );
    expect(h.directory.listMemberships()).toEqual([]);
    expect(h.scopeRegistry.size).toBe(0);
  });

  it('is retry-safe after failure and idempotent on repeated invocations after success', () => {
    const h = createHarness();
    const idempotencyKey = 'prov-retry-safe-1';

    // First attempt fails after finalize_provisioning and must roll back all mutations including ledger.
    const afterFinalizeOrchestrator = new FakeProvisioningOrchestrator({
      failAtStep: 'finalize_provisioning',
      failPhase: 'after',
    });

    expect(() =>
      provisionTenant({
        orgId: h.orgId,
        projectId: h.projectId,
        principal: h.principal,
        role: 'maintainer',
        idempotencyKey,
        directory: h.directory,
        repository: h.repository,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        backfill: { store: h.legacyStore, tenantOwnedPrefixes: ['run:', 'artifact:'] },
        audit: h.audit,
        orchestrator: afterFinalizeOrchestrator,
      }),
    ).toThrow(ProvisioningSagaError);

    expect(h.idempotencyLedger.size).toBe(0);
    expect(h.directory.listMemberships()).toEqual([]);
    expect(h.backingMap.size).toBe(0);

    // Retry with same idempotencyKey succeeds cleanly.
    const firstSuccess = provisionTenant({
      orgId: h.orgId,
      projectId: h.projectId,
      principal: h.principal,
      role: 'maintainer',
      idempotencyKey,
      directory: h.directory,
      repository: h.repository,
      seedRecords: h.seedRecords,
      scopeRegistry: h.scopeRegistry,
      idempotencyLedger: h.idempotencyLedger,
      backfill: { store: h.legacyStore, tenantOwnedPrefixes: ['run:', 'artifact:'] },
      audit: h.audit,
    });

    expect(firstSuccess.status).toBe('completed');
    expect(firstSuccess.replayed).toBe(false);
    expect(firstSuccess.createdRecordIds).toHaveLength(2);
    expect(firstSuccess.backfillReport?.moves).toHaveLength(2);
    expect(h.directory.listMemberships()).toHaveLength(1);
    expect(h.repository.list(firstSuccess.scope)).toHaveLength(2);

    // Second retry after completion replays idempotently without duplicating state.
    const replayed = provisionTenant({
      orgId: h.orgId,
      projectId: h.projectId,
      principal: h.principal,
      role: 'maintainer',
      idempotencyKey,
      directory: h.directory,
      repository: h.repository,
      seedRecords: h.seedRecords,
      scopeRegistry: h.scopeRegistry,
      idempotencyLedger: h.idempotencyLedger,
      backfill: { store: h.legacyStore, tenantOwnedPrefixes: ['run:', 'artifact:'] },
      audit: h.audit,
    });

    expect(replayed.replayed).toBe(true);
    expect(replayed.createdRecordIds).toEqual(firstSuccess.createdRecordIds);
    expect(h.directory.listMemberships()).toHaveLength(1);
    expect(h.repository.list(firstSuccess.scope)).toHaveLength(2);
    expect(h.legacyData.get('rbac:role:github:tenant-owner')).toEqual({ role: 'maintainer' });
  });

  it('rejects an idempotency replay when the tenant target or principal differs', () => {
    const h = createHarness();
    const idempotencyKey = 'prov-target-mismatch';

    provisionTenant({
      orgId: h.orgId,
      projectId: h.projectId,
      principal: h.principal,
      role: 'maintainer',
      idempotencyKey,
      directory: h.directory,
      repository: h.repository,
      seedRecords: h.seedRecords,
      scopeRegistry: h.scopeRegistry,
      idempotencyLedger: h.idempotencyLedger,
      audit: h.audit,
    });

    expect(() =>
      provisionTenant({
        orgId: h.orgId,
        projectId: newTenantId('prj'),
        principal: h.principal,
        role: 'maintainer',
        idempotencyKey,
        directory: h.directory,
        repository: h.repository,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        audit: h.audit,
      }),
    ).toThrow(/different provisioning target/);

    expect(() =>
      provisionTenant({
        orgId: h.orgId,
        projectId: h.projectId,
        principal: 'github:someone-else',
        role: 'maintainer',
        idempotencyKey,
        directory: h.directory,
        repository: h.repository,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        audit: h.audit,
      }),
    ).toThrow(/different provisioning target/);

    expect(h.scopeRegistry.size).toBe(1);
    expect(h.directory.listMemberships()).toHaveLength(1);
    expect(h.backingMap.size).toBe(2);
  });

  it('preserves an existing membership for another project when compensating', () => {
    const h = createHarness();
    const otherProject = newTenantId('prj');
    h.directory.provisionMembership({
      principal: h.principal,
      orgId: h.orgId,
      projects: [otherProject],
      role: 'maintainer',
    });

    const orchestrator = new FakeProvisioningOrchestrator({
      failAtStep: 'finalize_provisioning',
      failPhase: 'before',
    });

    expect(() =>
      provisionTenant({
        orgId: h.orgId,
        projectId: h.projectId,
        principal: h.principal,
        role: 'maintainer',
        idempotencyKey: 'prov-other-project-membership',
        directory: h.directory,
        repository: h.repository,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        audit: h.audit,
        orchestrator,
      }),
    ).toThrow(ProvisioningSagaError);

    expect(h.directory.listMemberships()).toEqual([
      {
        principal: h.principal,
        orgId: h.orgId,
        projects: [otherProject],
        role: 'maintainer',
      },
    ]);
  });

  it('completes compensation and omits completion audit when the audit sink throws', () => {
    const h = createHarness();
    const orchestrator = new FakeProvisioningOrchestrator({
      failAtStep: 'finalize_provisioning',
      failPhase: 'after',
    });
    const throwingAudit = () => {
      throw new Error('audit sink unavailable');
    };

    expect(() =>
      provisionTenant({
        orgId: h.orgId,
        projectId: h.projectId,
        principal: h.principal,
        role: 'maintainer',
        idempotencyKey: 'prov-audit-sink-throws',
        directory: h.directory,
        repository: h.repository,
        seedRecords: h.seedRecords,
        scopeRegistry: h.scopeRegistry,
        idempotencyLedger: h.idempotencyLedger,
        backfill: { store: h.legacyStore, tenantOwnedPrefixes: ['run:', 'artifact:'] },
        audit: throwingAudit,
        orchestrator,
      }),
    ).toThrow(ProvisioningSagaError);

    expect(h.scopeRegistry.size).toBe(0);
    expect(h.directory.listMemberships()).toEqual([]);
    expect(h.backingMap.size).toBe(0);
    expect(h.idempotencyLedger.size).toBe(0);
    expect(h.audits).toEqual([]);
  });

  it('keeps cross-tenant id ownership after deleting one of multiple scoped records', () => {
    const orgA = newTenantId('org');
    const orgB = newTenantId('org');
    const projectA = newTenantId('prj');
    const projectB = newTenantId('prj');
    const foreignProject = newTenantId('prj');
    const recordId = 'cfg-shared-id';
    const audits: AuditEntryInput[] = [];
    const repository = new ScopedRepository<ConfigRecord>({
      collection: 'cfg',
      audit: (entry) => audits.push(entry),
    });
    const scopeA = systemTenantScope(orgA, projectA);
    const scopeB = systemTenantScope(orgB, projectB);
    const scopeForeign = systemTenantScope(orgA, foreignProject);

    repository.upsert(scopeA, recordId, { name: 'a', tier: 'pro' });
    repository.upsert(scopeB, recordId, { name: 'b', tier: 'pro' });
    expect(repository.delete(scopeA, recordId)).toBe(true);

    expect(repository.get(scopeB, recordId)).toMatchObject({ id: recordId, name: 'b' });
    expect(repository.get(scopeForeign, recordId)).toBeNull();
    expect(audits.some((entry) => entry.action === 'tenant.access.denied')).toBe(true);
  });
});
