"use client";

import {
  TRIAGE_PRIORITIES,
  TRIAGE_STATUSES,
  TRIAGE_STATUS_LABELS,
  type TriageItemState,
  type TriagePriority,
  type TriageStatus,
} from "@/lib/triage/types";

export type TriageCardMutation = {
  status?: TriageStatus;
  priority?: TriagePriority;
};

export function TriageCard({
  item,
  onUpdate,
}: {
  item: TriageItemState;
  onUpdate: (item: TriageItemState, mutation: TriageCardMutation) => void;
}) {
  return (
    <article className="triage-card space-y-3" aria-label={`Finding ${item.signature}`}>
      <div className="min-w-0">
        <p className="truncate font-mono text-sm" title={item.signature}>{item.signature}</p>
        <p className="text-xs text-slate-500">
          {item.failureClass} · {item.occurrences} occurrence(s) · version {item.version}
        </p>
        <p className="text-xs text-slate-500">
          {item.assignee ? `Assigned to ${item.assignee}` : "Unassigned"} · {item.priority}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <label className="text-xs">
          Status
          <select
            aria-label={`Status for ${item.signature}`}
            value={item.status}
            onChange={(event) => onUpdate(item, { status: event.target.value as TriageStatus })}
            className="ml-1 rounded border border-slate-700 bg-slate-900 px-2 py-1"
          >
            {TRIAGE_STATUSES.map((status) => (
              <option key={status} value={status}>{TRIAGE_STATUS_LABELS[status]}</option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          Priority
          <select
            aria-label={`Priority for ${item.signature}`}
            value={item.priority}
            onChange={(event) => onUpdate(item, { priority: event.target.value as TriagePriority })}
            className="ml-1 rounded border border-slate-700 bg-slate-900 px-2 py-1"
          >
            {TRIAGE_PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>{priority}</option>
            ))}
          </select>
        </label>
      </div>
    </article>
  );
}
