/**
 * Singleton connection manager for SSE connections (#2191).
 *
 * Enforces max 1 SSE connection per origin (EventSource singleton pattern),
 * tracks health state, and handles reconnection with exponential backoff
 * (1s, 2s, 4s, 8s, max 30s).
 */

export type ConnectionHealth = 'connected' | 'reconnecting' | 'disconnected';

export type HealthCallback = (health: ConnectionHealth) => void;
export type ConnectionErrorCallback = (error: Error) => void;

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_RETRIES = 3;

function toAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const message = typeof reason === 'string' && reason.length > 0 ? reason : 'Stream connection aborted';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

class ConnectionManagerImpl {
  private health: ConnectionHealth = 'disconnected';
  private callbacks: Set<HealthCallback> = new Set();
  private errorCallbacks: Set<ConnectionErrorCallback> = new Set();
  private eventSource: EventSource | null = null;
  private currentUrl: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoff = INITIAL_BACKOFF_MS;
  private fallbackToPolling = false;
  private closed = true;
  private abortCleanup: (() => void) | null = null;

  getHealth(): ConnectionHealth {
    return this.health;
  }

  getActiveResourceCount(): {
    healthSubscribers: number;
    errorSubscribers: number;
    hasEventSource: boolean;
    hasReconnectTimer: boolean;
  } {
    return {
      healthSubscribers: this.callbacks.size,
      errorSubscribers: this.errorCallbacks.size,
      hasEventSource: this.eventSource !== null,
      hasReconnectTimer: this.reconnectTimer !== null,
    };
  }

  subscribe(callback: HealthCallback): () => void {
    this.callbacks.add(callback);
    callback(this.health);
    return () => {
      this.callbacks.delete(callback);
    };
  }

  onError(callback: ConnectionErrorCallback): () => void {
    this.errorCallbacks.add(callback);
    return () => {
      this.errorCallbacks.delete(callback);
    };
  }

  private emitError(error: Error): void {
    for (const cb of [...this.errorCallbacks]) {
      cb(error);
    }
  }

  private setHealth(health: ConnectionHealth) {
    if (this.health === health) return;
    this.health = health;
    for (const cb of [...this.callbacks]) {
      cb(health);
    }
  }

  connect(url: string, onMessage: (event: MessageEvent) => void, signal?: AbortSignal): void {
    this.disconnect();
    this.closed = false;

    if (signal) {
      if (signal.aborted) {
        this.closed = true;
        this.emitError(toAbortError(signal.reason));
        return;
      }
      const onAbort = () => {
        this.abort(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.abortCleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    this.currentUrl = url;
    this.reconnectAttempts = 0;
    this.backoff = INITIAL_BACKOFF_MS;
    this.fallbackToPolling = false;
    this.openConnection(onMessage);
  }

  private openConnection(onMessage: (event: MessageEvent) => void): void {
    if (this.closed || !this.currentUrl) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (typeof EventSource === 'undefined') {
      this.setHealth('disconnected');
      this.fallbackToPolling = true;
      this.emitError(new Error('EventSource is not available in this environment'));
      return;
    }

    this.setHealth('reconnecting');
    const source = new EventSource(this.currentUrl);
    this.eventSource = source;

    source.onopen = () => {
      if (this.closed || this.eventSource !== source) return;
      this.reconnectAttempts = 0;
      this.backoff = INITIAL_BACKOFF_MS;
      this.setHealth('connected');
    };

    source.onmessage = (event: MessageEvent) => {
      if (this.closed || this.eventSource !== source) return;
      onMessage(event);
    };

    source.onerror = () => {
      if (this.closed || this.eventSource !== source) return;
      source.onopen = null;
      source.onmessage = null;
      source.onerror = null;
      source.close();
      this.eventSource = null;
      this.reconnectAttempts++;

      this.emitError(
        new Error(`SSE connection error (attempt ${this.reconnectAttempts}/${MAX_RETRIES})`),
      );

      if (this.reconnectAttempts >= MAX_RETRIES) {
        this.fallbackToPolling = true;
        this.setHealth('disconnected');
        this.emitError(new Error('SSE connection failed after maximum retries'));
        return;
      }

      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.setHealth('reconnecting');
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.closed) {
          this.openConnection(onMessage);
        }
      }, this.backoff);
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    };
  }

  abort(reason?: unknown): void {
    const wasClosed = this.closed;
    this.disconnect();
    if (!wasClosed) {
      this.emitError(toAbortError(reason));
    }
  }

  disconnect(): void {
    this.closed = true;
    if (this.abortCleanup) {
      this.abortCleanup();
      this.abortCleanup = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.onopen = null;
      this.eventSource.onmessage = null;
      this.eventSource.onerror = null;
      this.eventSource.close();
      this.eventSource = null;
    }
    this.currentUrl = null;
    this.reconnectAttempts = 0;
    this.backoff = INITIAL_BACKOFF_MS;
    this.setHealth('disconnected');
  }

  shouldFallbackToPolling(): boolean {
    return this.fallbackToPolling;
  }

  forceReconnect(onMessage: (event: MessageEvent) => void): void {
    if (this.closed || !this.currentUrl) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.backoff = INITIAL_BACKOFF_MS;
    this.fallbackToPolling = false;
    this.openConnection(onMessage);
  }
}

export const connectionManager = new ConnectionManagerImpl();
