/**
 * Tenant provisioning saga with deterministic reverse compensation (#2614 / HRD-154).
 *
 * Orchestrates multi-step tenant onboarding:
 *   1. allocate_scope
 *   2. provision_membership
 *   3. seed_repository
 *   4. run_backfill
 *   5. finalize_provisioning
 *
 * Any failure (including partial mid-step failures or backfill conflicts) triggers
 * reverse-order compensation across every completed step, logs every compensation
 * action to the audit sink and returned log, and leaves zero partial state so
 * retries are safe.
 */

import { recordAuditEvent } from '../audit/audit-sink';
import type { UserRole } from '../storage/role-store';
import { rollbackBackfill, runBackfill, type BackfillReport, type BackfillStore } from './backfill';
import type { MutableMembershipDirectory } from './membership-runtime';
import type { ScopedRepository } from './scoped-repository';
import { systemTenantScope, type TenantAuditSink, type TenantScope } from './tenant-scope';

export type ProvisioningStepName =
  | 'allocate_scope'
  | 'provision_membership'
  | 'seed_repository'
  | 'run_backfill'
  | 'finalize_provisioning';

export interface CompensationLogEntry {
  step: ProvisioningStepName;
  status: 'compensated' | 'compensation_failed';
  detail: string;
  error?: string;
}

export interface ProvisioningResult {
  status: 'completed';
  replayed: boolean;
  idempotencyKey: string;
  principal: string;
  role: UserRole;
  scope: TenantScope;
  executedSteps: ProvisioningStepName[];
  createdRecordIds: string[];
  backfillReport: BackfillReport | null;
}

export interface ProvisioningOrchestrator {
  runStep<R>(step: ProvisioningStepName, execute: () => R): R;
  compensateStep(step: ProvisioningStepName, compensate: () => void): void;
}

export const defaultProvisioningOrchestrator: ProvisioningOrchestrator = {
  runStep: (_step, execute) => execute(),
  compensateStep: (_step, compensate) => compensate(),
};

export interface ProvisioningSagaOptions<T extends object> {
  orgId: string;
  projectId: string;
  principal: string;
  role: UserRole;
  idempotencyKey: string;
  directory: MutableMembershipDirectory;
  repository: ScopedRepository<T>;
  seedRecords: Array<{ id: string; data: T }>;
  scopeRegistry?: Set<string>;
  idempotencyLedger?: Map<string, ProvisioningResult>;
  backfill?: {
    store: BackfillStore;
    tenantOwnedPrefixes: readonly string[];
  };
  audit?: TenantAuditSink;
  orchestrator?: ProvisioningOrchestrator;
}

export class ProvisioningSagaError extends Error {
  readonly failedStep: ProvisioningStepName;
  readonly compensations: CompensationLogEntry[];
  readonly executedSteps: ProvisioningStepName[];

  constructor(
    message: string,
    failedStep: ProvisioningStepName,
    executedSteps: ProvisioningStepName[],
    compensations: CompensationLogEntry[],
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ProvisioningSagaError';
    this.failedStep = failedStep;
    this.executedSteps = executedSteps;
    this.compensations = compensations;
  }
}

export function provisionTenant<T extends object>(
  options: ProvisioningSagaOptions<T>,
): ProvisioningResult {
  const audit = options.audit ?? recordAuditEvent;
  const emitAudit: TenantAuditSink = (entry) => {
    try {
      audit(entry);
    } catch {}
  };
  const orchestrator = options.orchestrator ?? defaultProvisioningOrchestrator;
  const target = `org/${options.orgId}/project/${options.projectId}`;
  const requestedScope = systemTenantScope(options.orgId, options.projectId);

  const existingResult = options.idempotencyLedger?.get(options.idempotencyKey);
  if (existingResult) {
    if (
      existingResult.scope.orgId !== requestedScope.orgId ||
      existingResult.scope.projectId !== requestedScope.projectId ||
      existingResult.principal !== options.principal ||
      existingResult.role !== options.role
    ) {
      throw new Error(
        `Idempotency key "${options.idempotencyKey}" was already used for a different provisioning target`,
      );
    }
    return {
      ...existingResult,
      replayed: true,
    };
  }

  emitAudit({
    action: 'tenant.provision.started',
    actor: options.principal,
    target,
    orgId: options.orgId,
    metadata: { idempotencyKey: options.idempotencyKey, projectId: options.projectId },
  });

  const executedSteps: ProvisioningStepName[] = [];
  const compensationStack: Array<{ step: ProvisioningStepName; detail: string; fn: () => void }> = [];

  let scope: TenantScope | null = null;
  const createdRecordIds: string[] = [];
  const state: { backfillReport: BackfillReport | null } = { backfillReport: null };

  const runStep = <R>(step: ProvisioningStepName, execute: () => R): R => {
    try {
      const value = orchestrator.runStep(step, execute);
      executedSteps.push(step);
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emitAudit({
        action: 'tenant.provision.failed',
        actor: options.principal,
        target,
        orgId: options.orgId,
        metadata: { step, error: message, idempotencyKey: options.idempotencyKey },
      });

      const compensations: CompensationLogEntry[] = [];
      for (let i = compensationStack.length - 1; i >= 0; i--) {
        const entry = compensationStack[i];
        try {
          orchestrator.compensateStep(entry.step, entry.fn);
          const logEntry: CompensationLogEntry = {
            step: entry.step,
            status: 'compensated',
            detail: entry.detail,
          };
          compensations.push(logEntry);
          emitAudit({
            action: 'tenant.provision.compensated',
            actor: options.principal,
            target,
            orgId: options.orgId,
            metadata: {
              step: entry.step,
              detail: entry.detail,
              compensationOrder: compensations.length,
              idempotencyKey: options.idempotencyKey,
            },
          });
        } catch (compErr) {
          const compMsg = compErr instanceof Error ? compErr.message : String(compErr);
          const logEntry: CompensationLogEntry = {
            step: entry.step,
            status: 'compensation_failed',
            detail: entry.detail,
            error: compMsg,
          };
          compensations.push(logEntry);
          emitAudit({
            action: 'tenant.provision.compensated',
            actor: options.principal,
            target,
            orgId: options.orgId,
            metadata: {
              step: entry.step,
              detail: entry.detail,
              error: compMsg,
              status: 'compensation_failed',
              compensationOrder: compensations.length,
              idempotencyKey: options.idempotencyKey,
            },
          });
        }
      }

      throw new ProvisioningSagaError(
        `Tenant provisioning failed at step "${step}": ${message}`,
        step,
        executedSteps,
        compensations,
        error,
      );
    }
  };

  // Step 1: Validate and allocate tenant scope
  scope = runStep('allocate_scope', () => {
    if (options.scopeRegistry) {
      const key = `${options.orgId}/${options.projectId}`;
      const existed = options.scopeRegistry.has(key);
      if (!existed) {
        options.scopeRegistry.add(key);
        compensationStack.push({
          step: 'allocate_scope',
          detail: `Released allocated scope ${key}`,
          fn: () => {
            options.scopeRegistry!.delete(key);
          },
        });
      }
    }
    return requestedScope;
  });

  // Step 2: Provision principal membership
  runStep('provision_membership', () => {
    const { created } = options.directory.provisionMembership({
      principal: options.principal,
      orgId: options.orgId,
      projects: [options.projectId],
      role: options.role,
    });
    if (created) {
      compensationStack.push({
        step: 'provision_membership',
        detail: `Revoked membership for ${options.principal} in ${options.orgId}`,
        fn: () => {
          options.directory.revokeMembership({
            principal: options.principal,
            orgId: options.orgId,
            projects: [options.projectId],
            role: options.role,
          });
        },
      });
    }
  });

  // Step 3: Seed scoped repository records (rollback partial writes on step failure)
  runStep('seed_repository', () => {
    const seededThisAttempt: string[] = [];
    compensationStack.push({
      step: 'seed_repository',
      detail: `Removed ${options.seedRecords.length} seeded record(s) from ${target}`,
      fn: () => {
        for (const id of [...seededThisAttempt].reverse()) {
          options.repository.delete(scope!, id);
        }
      },
    });

    for (const seed of options.seedRecords) {
      const { record, created } = options.repository.upsert(scope!, seed.id, seed.data);
      if (created) {
        seededThisAttempt.push(record.id);
        createdRecordIds.push(record.id);
      }
    }
  });

  // Step 4: Optional legacy backfill migration
  runStep('run_backfill', () => {
    if (!options.backfill) return;
    const report = runBackfill(options.backfill.store, {
      tenantOwnedPrefixes: options.backfill.tenantOwnedPrefixes,
      dryRun: false,
      orgId: options.orgId,
      projectId: options.projectId,
    });
    state.backfillReport = report;
    if (report.moves.length > 0) {
      compensationStack.push({
        step: 'run_backfill',
        detail: `Rolled back ${report.moves.length} backfilled key(s)`,
        fn: () => {
          rollbackBackfill(options.backfill!.store, report);
        },
      });
    }
    if (report.conflicts.length > 0) {
      throw new Error(`Backfill encountered ${report.conflicts.length} conflict(s)`);
    }
  });

  // Step 5: Finalize provisioning and commit idempotency ledger
  const result: ProvisioningResult = {
    status: 'completed',
    replayed: false,
    idempotencyKey: options.idempotencyKey,
    principal: options.principal,
    role: options.role,
    scope,
    executedSteps: [...executedSteps, 'finalize_provisioning'],
    createdRecordIds,
    backfillReport: state.backfillReport,
  };

  runStep('finalize_provisioning', () => {
    if (options.idempotencyLedger) {
      compensationStack.push({
        step: 'finalize_provisioning',
        detail: `Removed uncommitted idempotency entry ${options.idempotencyKey}`,
        fn: () => {
          options.idempotencyLedger!.delete(options.idempotencyKey);
        },
      });
      options.idempotencyLedger.set(options.idempotencyKey, result);
    }
  });

  emitAudit({
    action: 'tenant.provision.completed',
    actor: options.principal,
    target,
    orgId: options.orgId,
    metadata: {
      idempotencyKey: options.idempotencyKey,
      createdRecords: createdRecordIds.length,
      backfillMoves: state.backfillReport?.moves.length ?? 0,
    },
  });

  return result;
}
