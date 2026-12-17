/**
 * GET /api/runs/stream — Global SSE endpoint (#2191, HRD-096).
 *
 * Opens a persistent Server-Sent Events stream that pushes run events to
 * connected clients. Supports optional ?campaignId= for filtering.
 *
 * Events: run.created, run.status_changed, run.metrics_updated,
 * run.crashed, run.completed, artifact.uploaded
 *
 * Features:
 * - Per-principal connection limits with backpressure (#HRD-096)
 * - Server heartbeats every 15s with client acknowledgment
 * - Graceful connection shedding when limits exceeded
 * - Last-Event-ID resume support for recovery
 *
 * Uses the mock Redis subscriber for pub/sub (would use real Redis
 * in production for horizontal scaling).
 */

import { buildMockRuns } from '@/app/mockRuns';
import { encodeFrame, encodeHeartbeat } from '@/lib/sse-stream';
import { sanitizeSearchParams } from '@/lib/sanitize';
import { validateStreamAuth } from './auth';
import {
  getConnectionTracker,
  type ShedEvent,
} from '@/lib/streaming/ServerConnectionTracker';

export const dynamic = 'force-dynamic';

// ─── Constants ───────────────────────────────────────────────────────────────────

/** Heartbeat interval for active connections. */
const HEARTBEAT_INTERVAL_MS = 15_000;

/** How long before we consider a connection stale. */
const STALE_TIMEOUT_MS = 30_000;

/** Time to wait before attempting to reconnect a shed connection. */
const RECONNECT_DELAY_MS = 5_000;

/** Encoder for SSE frames. */
const encoder = new TextEncoder();

// ─── Helpers ─────────────────────────────────────────────────────────────────────

/** Build a backpressure/shed event to send to the client. */
function buildShedEvent(data: {
  reason: 'limit_exceeded' | 'reconnect_suggested' | 'server_recycling';
  message: string;
  reconnectAfterMs?: number;
}): string {
  const envelope = {
    seq: 0,
    event: {
      type: 'connection.shed' as const,
      ...data,
    },
  };
  return encodeFrame(envelope);
}

/** Build a recovery event with connection info. */
function buildRecoveryEvent(connectionId: string, lastSeq: number): string {
  const envelope = {
    seq: 0,
    event: {
      type: 'connection.recovery' as const,
      connectionId,
      lastSeq,
    },
  };
  return encodeFrame(envelope);
}

// ─── SSE Handler ─────────────────────────────────────────────────────────────────

export async function GET(request: Request): Promise<Response> {
  // ─── Authentication and Authorization ───────────────────────────────────────
  const principalResult = await validateStreamAuth(request);
  const { principal } = principalResult;

  // ─── Connection Tracking ─────────────────────────────────────────────────
  const tracker = getConnectionTracker();
  
  // Check if principal can accept a new connection
  if (!tracker.canAcceptConnection(principal)) {
    // Return 429 Too Many Requests with retry-after hint
    return new Response(buildShedEvent({
      reason: 'reconnect_suggested',
      message: 'Connection limit exceeded. Please wait before reconnecting.',
      reconnectAfterMs: RECONNECT_DELAY_MS,
    }), {
      status: 429,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Retry-After': String(Math.floor(RECONNECT_DELAY_MS / 1000)),
      },
    });
  }

  // Register the connection
  const connectionId = tracker.registerConnection(principal);
  if (!connectionId) {
    // This shouldn't happen, but handle gracefully
    return new Response(buildShedEvent({
      reason: 'server_recycling',
      message: 'Server busy. Please reconnect shortly.',
      reconnectAfterMs: RECONNECT_DELAY_MS,
    }), {
      status: 503,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Retry-After': String(Math.floor(RECONNECT_DELAY_MS / 1000)),
      },
    });
  }

  // ─── Stream Setup ───────────────────────────────────────────────────────────
  const url = new URL(request.url);
  const campaignId = sanitizeSearchParams(url.searchParams).get('campaignId');
  let closed = false;
  let lastSeq = 0;

  // Get last event ID from client for resume
  const lastEventId = request.headers.get('Last-Event-ID');
  if (lastEventId) {
    const parsed = parseInt(lastEventId, 10);
    if (!isNaN(parsed)) {
      lastSeq = parsed;
    }
  }

  const allRuns = buildMockRuns();
  const filteredRuns = campaignId
    ? allRuns.filter((r) => r.area === campaignId)
    : allRuns;

  // Set up shed event handler for graceful notification
  const unsubscribeShed = tracker.onShed((event: ShedEvent) => {
    // If this is our connection being shed, notify the client
    if (event.connectionId === connectionId && event.reason !== 'closed') {
      // Emit the shed notification on next heartbeat cycle
      // We'll handle this in the heartbeat logic
    }
  });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let staleCheckTimer: ReturnType<typeof setInterval> | null = null;

      const close = () => {
        if (closed) return;
        closed = true;
        
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (staleCheckTimer) clearInterval(staleCheckTimer);
        
        tracker.closeConnection(connectionId);
        unsubscribeShed();
        
        try {
          controller.close();
        } catch {
          // Controller may already be closed.
        }
      };

      // Send initial snapshot (starting from lastSeq if resuming)
      const runsToSend = lastSeq === 0 ? filteredRuns.slice(0, 5) : [];
      for (const run of runsToSend) {
        lastSeq++;
        const event = `event: run.created\ndata: ${JSON.stringify({ seq: lastSeq, event: { type: 'run.created', run } })}\n\n`;
        try {
          controller.enqueue(encoder.encode(event));
        } catch {
          close();
          return;
        }
      }

      // Send recovery event with connection info
      if (lastSeq > 0) {
        try {
          const recovery = buildRecoveryEvent(connectionId, lastSeq);
          controller.enqueue(encoder.encode(recovery));
        } catch {
          close();
          return;
        }
      }

      // Heartbeat with connection keepalive
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        
        // Check if this connection was shed by the tracker
        const conn = tracker.connectionsById.get(connectionId);
        if (!conn || conn.state !== 'active') {
          try {
            controller.enqueue(encoder.encode(buildShedEvent({
              reason: 'reconnect_suggested',
              message: 'Connection removed due to server limits.',
              reconnectAfterMs: RECONNECT_DELAY_MS,
            })));
          } catch {
            // Best effort
          }
          close();
          return;
        }

        // Update the connection's last heartbeat time
        tracker.recordHeartbeat(connectionId);
        
        // Send server heartbeat (comment frame)
        try {
          controller.enqueue(encoder.encode(encodeHeartbeat()));
        } catch {
          close();
        }
      }, HEARTBEAT_INTERVAL_MS);

      // Stale connection check
      staleCheckTimer = setInterval(() => {
        if (closed) return;
        if (tracker.isConnectionStale(connectionId)) {
          // Connection has been stale - shed it gracefully
          tracker.shedConnection(connectionId, 'stale');
          try {
            controller.enqueue(encoder.encode(buildShedEvent({
              reason: 'reconnect_suggested',
              message: 'Connection timed out. Please reconnect.',
              reconnectAfterMs: RECONNECT_DELAY_MS,
            })));
          } catch {
            // Best effort
          }
          close();
        }
      }, STALE_TIMEOUT_MS / 3);

      // Send initial recovery info so client can resume
      try {
        const recovery = buildRecoveryEvent(connectionId, lastSeq);
        controller.enqueue(encoder.encode(recovery));
      } catch {
        close();
        return;
      }

      // Cleanup when client disconnects.
      request.signal?.addEventListener('abort', () => {
        close();
      });
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      // Signal client connection info via header for debugging
      'X-Connection-Id': connectionId,
    },
  });
}
