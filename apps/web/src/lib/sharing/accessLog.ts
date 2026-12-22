// WIP scaffold for issue #2274. In-memory only; no persistence or aggregation yet.

export interface ShareAccessEvent {
  token: string;
  accessedAt: string;
  referrer?: string;
  entityType?: "run" | "campaign" | "dashboard" | "chart" | "report";
  entityId?: string;
  outcome?: "allowed" | "denied";
  reason?: string;
}

export interface ShareAccessLog {
  recordAccess(event: ShareAccessEvent): void;
  getAccessLog(token: string): ShareAccessEvent[];
  clear(): void;
}

export function createAccessLog(): ShareAccessLog {
  const entries: ShareAccessEvent[] = [];

  return {
    recordAccess(event: ShareAccessEvent): void {
      entries.push({ ...event });
    },
    getAccessLog(token: string): ShareAccessEvent[] {
      return entries
        .filter((event) => event.token === token)
        .map((event) => ({ ...event }));
    },
    clear(): void {
      entries.length = 0;
    },
  };
}

const defaultAccessLog = createAccessLog();

export function recordAccess(event: ShareAccessEvent): void {
  defaultAccessLog.recordAccess(event);
}

export function getAccessLog(token: string): ShareAccessEvent[] {
  return defaultAccessLog.getAccessLog(token);
}

export function clearAccessLog(): void {
  defaultAccessLog.clear();
}
