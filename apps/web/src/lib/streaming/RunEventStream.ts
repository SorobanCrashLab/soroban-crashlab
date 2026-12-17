/**
 * SSE client with fallback chain: SSE -> WebSocket -> Long-polling (#2191).
 *
 * Tries SSE first (most efficient for unidirectional server push).
 * Falls back to WebSocket if SSE fails 3x (if the proxy supports WS upgrades).
 * Falls back to long-polling (15s interval) as a last resort.
 */

import { connectionManager, type ConnectionHealth } from './connectionManager';
import type { AllEventTypes as _AllEventTypes, StreamEventType, StreamEnvelope } from './eventTypes';
import { selectBestTransport, type TransportType } from './fallback/transportFactory';

type EventCallback = (envelope: StreamEnvelope) => void;
type HealthCallback = (health: ConnectionHealth) => void;
type ErrorCallback = (error: Error) => void;

const POLL_INTERVAL_MS = 15_000;

function toAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const message = typeof reason === 'string' && reason.length > 0 ? reason : 'RunEventStream aborted';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export class RunEventStream {
  private listeners: Map<StreamEventType, Set<EventCallback>> = new Map();
  private healthCallbacks: Set<HealthCallback> = new Set();
  private errorCallbacks: Set<ErrorCallback> = new Set();
  private lastSeq = 0;
  private campaignId: string | null = null;
  private runId: string | null = null;
  private connected = false;
  private closed = false;
  private aborted = false;
  private transportType: TransportType | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollAbortController: AbortController | null = null;
  private transport: { close: () => void; onMessage: ((msg: string) => void) | null } | null = null;
  private externalSignal: AbortSignal | null = null;
  private abortSignalCleanup: (() => void) | null = null;
  private sseHealthUnsub: (() => void) | null = null;
  private sseErrorUnsub: (() => void) | null = null;

  constructor(
    runId?: string,
    options?: { campaignId?: string; signal?: AbortSignal; onError?: ErrorCallback },
  ) {
    this.runId = runId ?? null;
    this.campaignId = options?.campaignId ?? null;
    this.externalSignal = options?.signal ?? null;
    if (options?.onError) {
      this.errorCallbacks.add(options.onError);
    }
  }

  connect(signal?: AbortSignal): void {
    this.teardownTransport();
    this.closed = false;
    this.aborted = false;

    const activeSignal = signal ?? this.externalSignal;
    if (activeSignal) {
      if (activeSignal.aborted) {
        this.abort(activeSignal.reason);
        return;
      }
      const onAbort = () => {
        this.abort(activeSignal.reason);
      };
      activeSignal.addEventListener('abort', onAbort, { once: true });
      this.abortSignalCleanup = () => {
        activeSignal.removeEventListener('abort', onAbort);
      };
    }

    const url = this.buildURL();
    const bestType = selectBestTransport();
    this.transportType = bestType;

    if (bestType === 'sse') {
      this.connectSSE(url, activeSignal ?? undefined);
    } else if (bestType === 'websocket') {
      this.connectWebSocket(url);
    } else {
      this.connectLongPolling(url);
    }
  }

  private buildURL(): string {
    const params = new URLSearchParams();
    if (this.runId) params.set('runId', this.runId);
    if (this.campaignId) params.set('campaignId', this.campaignId);
    return `/api/runs/stream${params.toString() ? '?' + params.toString() : ''}`;
  }

  private connectSSE(url: string, signal?: AbortSignal): void {
    if (this.closed) return;

    this.sseErrorUnsub = connectionManager.onError((err) => {
      if (!this.aborted) {
        this.reportError(err);
      }
    });

    this.sseHealthUnsub = connectionManager.subscribe((health) => {
      this.connected = health === 'connected';
      for (const cb of [...this.healthCallbacks]) {
        cb(health);
      }
    });

    connectionManager.connect(
      url,
      (message: MessageEvent) => {
        if (!this.closed) {
          this.handleMessage(message.data);
        }
      },
      signal,
    );
  }

  private connectWebSocket(url: string): void {
    if (this.closed) return;
    if (typeof WebSocket === 'undefined') {
      this.connectLongPolling(url);
      return;
    }

    const wsUrl = url.replace(/^http/, 'ws').replace('/api/', '/');
    try {
      const ws = new WebSocket(wsUrl);
      const detach = () => {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
      };

      this.transport = {
        close: () => {
          detach();
          ws.close();
        },
        onMessage: null,
      };

      ws.onopen = () => {
        if (this.closed) return;
        this.connected = true;
        for (const cb of [...this.healthCallbacks]) {
          cb('connected');
        }
      };

      ws.onmessage = (event) => {
        if (this.closed) return;
        this.handleMessage(event.data);
      };

      ws.onerror = () => {
        if (this.closed) return;
        this.connected = false;
        this.reportError(new Error('WebSocket stream error'));
        for (const cb of [...this.healthCallbacks]) {
          cb('reconnecting');
        }
      };

      ws.onclose = () => {
        detach();
        if (this.closed) return;
        this.connected = false;
        for (const cb of [...this.healthCallbacks]) {
          cb('disconnected');
        }
        // Fall back to long-polling only while stream remains open.
        this.connectLongPolling(url);
      };
    } catch (err) {
      this.reportError(err instanceof Error ? err : new Error(String(err)));
      if (!this.closed) {
        this.connectLongPolling(url);
      }
    }
  }

  private connectLongPolling(url: string): void {
    if (this.closed) return;
    this.transportType = 'longpoll';
    this.connected = true;
    for (const cb of [...this.healthCallbacks]) {
      cb('connected');
    }

    const pollAbort = new AbortController();
    this.pollAbortController = pollAbort;
    let inFlight = false;

    const poll = async () => {
      if (this.closed || pollAbort.signal.aborted || inFlight) return;
      inFlight = true;
      try {
        const queryUrl = url + (url.includes('?') ? '&' : '?') + `after=${this.lastSeq}`;
        const response = await fetch(queryUrl, { signal: pollAbort.signal });
        if (this.closed || pollAbort.signal.aborted) return;
        if (response.ok) {
          const data = await response.text();
          if (this.closed || pollAbort.signal.aborted) return;
          if (data) this.handleMessage(data);
        } else {
          this.reportError(new Error(`Long-polling request failed with status ${response.status}`));
        }
      } catch (err) {
        if (!this.closed && !pollAbort.signal.aborted && !isAbortError(err)) {
          this.reportError(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        inFlight = false;
      }
    };

    void poll();
    this.pollTimer = setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);

    this.transport = {
      close: () => {
        if (!pollAbort.signal.aborted) {
          pollAbort.abort();
        }
        if (this.pollAbortController === pollAbort) {
          this.pollAbortController = null;
        }
        if (this.pollTimer) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
        }
      },
      onMessage: null,
    };
  }

  private handleMessage(data: string): void {
    if (this.closed) return;
    try {
      const envelope = JSON.parse(data) as StreamEnvelope;
      if (envelope.seq <= this.lastSeq) return;
      this.lastSeq = envelope.seq;

      const eventType = envelope.event.type as StreamEventType;
      const callbacks = this.listeners.get(eventType);
      if (callbacks) {
        for (const cb of [...callbacks]) {
          cb(envelope);
        }
      }
    } catch (err) {
      this.reportError(err instanceof Error ? err : new Error('Failed to parse stream message'));
    }
  }

  private reportError(error: Error): void {
    for (const cb of [...this.errorCallbacks]) {
      cb(error);
    }
  }

  private teardownTransport(): void {
    if (this.abortSignalCleanup) {
      this.abortSignalCleanup();
      this.abortSignalCleanup = null;
    }
    if (this.sseHealthUnsub) {
      this.sseHealthUnsub();
      this.sseHealthUnsub = null;
    }
    if (this.sseErrorUnsub) {
      this.sseErrorUnsub();
      this.sseErrorUnsub = null;
    }
    if (this.transportType === 'sse') {
      connectionManager.disconnect();
    }
    if (this.pollAbortController) {
      if (!this.pollAbortController.signal.aborted) {
        this.pollAbortController.abort();
      }
      this.pollAbortController = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.transport) {
      this.transport.close();
      this.transport = null;
    }
    this.connected = false;
  }

  on(eventType: StreamEventType, callback: EventCallback): void {
    if (this.closed) return;
    if (!this.listeners.has(eventType)) {
      this.listeners.set(eventType, new Set());
    }
    this.listeners.get(eventType)!.add(callback);
  }

  off(eventType: StreamEventType, callback: EventCallback): void {
    this.listeners.get(eventType)?.delete(callback);
  }

  onHealth(callback: HealthCallback): () => void {
    this.healthCallbacks.add(callback);
    callback(this.connected ? 'connected' : 'disconnected');
    return () => {
      this.healthCallbacks.delete(callback);
    };
  }

  onError(callback: ErrorCallback): () => void {
    this.errorCallbacks.add(callback);
    return () => {
      this.errorCallbacks.delete(callback);
    };
  }

  getHealth(): ConnectionHealth {
    return this.connected ? 'connected' : 'disconnected';
  }

  isClosed(): boolean {
    return this.closed;
  }

  hasActiveHandles(): boolean {
    return (
      this.pollTimer !== null ||
      this.pollAbortController !== null ||
      this.transport !== null ||
      this.sseHealthUnsub !== null ||
      this.sseErrorUnsub !== null ||
      this.abortSignalCleanup !== null
    );
  }

  abort(reason?: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.closed = true;
    const error = toAbortError(reason);
    this.teardownTransport();
    this.reportError(error);
    this.listeners.clear();
    this.healthCallbacks.clear();
    this.errorCallbacks.clear();
  }

  close(): void {
    this.closed = true;
    this.teardownTransport();
    this.listeners.clear();
    this.healthCallbacks.clear();
    this.errorCallbacks.clear();
  }
}
