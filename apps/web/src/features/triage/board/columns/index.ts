import { TRIAGE_STATUSES, TRIAGE_STATUS_LABELS, type TriageStatus } from "@/lib/triage/types";

export interface BoardColumn {
  state: TriageStatus;
  label: string;
}

export const BOARD_COLUMNS: readonly BoardColumn[] = TRIAGE_STATUSES.map((state) => ({
  state,
  label: TRIAGE_STATUS_LABELS[state],
}));
