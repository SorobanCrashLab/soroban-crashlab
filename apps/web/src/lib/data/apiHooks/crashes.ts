// Crashes resource hook and transactional repository (#2276, #2533 / HRD-073).
import {
  createResourceHook,
  createTransactionalRepository,
  type ResourceWriteAdapter,
} from "./createResourceHook";
import { runTransaction, type DataTransaction, type TransactionOptions } from "../transaction";

export interface CrashRecord {
  id: string;
  campaignId: string;
  severity: string;
  status: string;
  [key: string]: unknown;
}

export const useCrash = createResourceHook("/api/crashes");

export const crashesRepository = createTransactionalRepository<CrashRecord>("/api/crashes");

export function updateCrashTransactionally(
  work: (tx: DataTransaction) => Promise<void> | void,
  options?: TransactionOptions,
): Promise<void> {
  return runTransaction(work, options);
}

export type CrashWriteAdapter = ResourceWriteAdapter<CrashRecord>;
