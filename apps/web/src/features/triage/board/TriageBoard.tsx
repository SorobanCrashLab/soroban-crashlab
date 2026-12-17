"use client";

import { BOARD_COLUMNS } from "./columns";
import { TriageCard } from "./cards/TriageCard";
import { useTriageBoard } from "./hooks/useTriageBoard";

export function TriageBoard() {
  const { items, isLoading, error, conflict, updateItem, resolveConflict } = useTriageBoard();

  if (isLoading) {
    return <div role="status">Loading triage board…</div>;
  }

  return (
    <div className="space-y-4">
      {error ? <p role="alert" className="text-sm text-red-600">{error}</p> : null}
      <div className="triage-board" role="region" aria-label="Triage workflow board">
        {BOARD_COLUMNS.map((column) => (
          <div key={column.state} className="triage-board__column" aria-label={column.label}>
            <h3>{column.label}</h3>
            {items
              .filter((item) => item.status === column.state)
              .map((item) => (
                <TriageCard
                  key={item.id}
                  item={item}
                  onUpdate={(current, mutation) => { void updateItem(current, mutation); }}
                />
              ))}
          </div>
        ))}
        {items.length === 0 && !error ? <p className="text-meta">No triage findings are available.</p> : null}
      </div>

      {conflict ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="triage-conflict-title"
            className="w-full max-w-lg space-y-4 rounded-xl border border-amber-700 bg-slate-950 p-5 text-slate-100 shadow-xl"
          >
            <div>
              <h2 id="triage-conflict-title" className="text-lg font-semibold">This finding changed elsewhere</h2>
              <p className="mt-1 text-sm text-slate-300">
                Another maintainer saved version {conflict.current.version}. Review the latest values before applying your edit.
              </p>
            </div>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div><dt className="text-slate-400">Latest status</dt><dd>{conflict.current.status}</dd></div>
              <div><dt className="text-slate-400">Latest priority</dt><dd>{conflict.current.priority}</dd></div>
              <div><dt className="text-slate-400">Latest assignee</dt><dd>{conflict.current.assignee ?? "Unassigned"}</dd></div>
              <div><dt className="text-slate-400">Your edit</dt><dd>{Object.entries(conflict.mutation).map(([field, value]) => `${field}: ${value}`).join(", ")}</dd></div>
            </dl>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="rounded border border-slate-600 px-3 py-2 text-sm" onClick={() => { void resolveConflict("dismiss"); }}>
                Keep latest
              </button>
              <button type="button" className="rounded bg-amber-600 px-3 py-2 text-sm font-semibold" onClick={() => { void resolveConflict("merge"); }}>
                Apply my edit to latest
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
