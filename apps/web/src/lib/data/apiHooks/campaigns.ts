// Campaigns resource hook and transactional repository (#2276, #2533 / HRD-073).
import {
  createResourceHook,
  createTransactionalRepository,
  type ResourceWriteAdapter,
} from "./createResourceHook";
import { runTransaction, type DataTransaction, type TransactionOptions } from "../transaction";

export interface CampaignRecord {
  id: string;
  name: string;
  status: string;
  crashIds?: string[];
  [key: string]: unknown;
}

export const useCampaign = createResourceHook("/api/campaigns");

export const campaignsRepository = createTransactionalRepository<CampaignRecord>("/api/campaigns");

export function updateCampaignTransactionally(
  work: (tx: DataTransaction) => Promise<void> | void,
  options?: TransactionOptions,
): Promise<void> {
  return runTransaction(work, options);
}

export type CampaignWriteAdapter = ResourceWriteAdapter<CampaignRecord>;
