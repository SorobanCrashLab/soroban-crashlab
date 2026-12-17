// WIP scaffold for issue #2282. Virtualized server-side-filtered table view is not implemented yet.
"use client";

import type { TriageItemState } from "@/lib/triage/types";

export function TriageTableView({ items }: { items: TriageItemState[] }) {
  return (
    <table className="triage-table">
      <thead>
        <tr>
          <th>Finding</th>
          <th>Status</th>
          <th>Owner</th>
          <th>Version</th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <tr key={item.id}>
            <td className="font-mono">{item.signature}</td>
            <td>{item.status}</td>
            <td>{item.assignee ?? "Unassigned"}</td>
            <td>{item.version}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
