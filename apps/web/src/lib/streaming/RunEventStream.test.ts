/**
 * Tests for RunEventStream (#2191, #2613 / HRD-153).
 *
 * Tests connection establishment, reconnection with backoff, fallback chain
 * activation, mid-stream cancellation, timer/worker leak detection, and error
 * reporting.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RunEventStream } from './RunEventStream';
import { connectionManager } from './connectionManager';

class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  url: string;
  readyState = 0;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
    setTimeout(() => {
      if (this.readyState === 2) return;
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    }, 0);
  }

  close() {
    this.readyState = 2;
  }
}

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  url: string;
  readyState = 0;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  close() {
    this.readyState = 3;
    this.onclose?.(new Event('close') as unknown as CloseEvent);
  }
}

interface HandleTracker {
  activeTimeouts: Set<unknown>;
  activeIntervals: Set<unknown>;
  restore: () => void;
}

function instrumentTimers(): HandleTracker {
  const activeTimeouts = new Set<unknown>();
  const activeIntervals = new Set<unknown>();

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    let handle: unknown;
    const wrapped = (...cbArgs: unknown[]) => {
      activeTimeouts.delete(handle);
      fn(...cbArgs);
    };
    handle = origSetTimeout(wrapped as TimerHandler, delay, ...args);
    activeTimeouts.add(handle);
    return handle as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle !== undefined) activeTimeouts.delete(handle);
    return origClearTimeout(handle);
  }) as typeof clearTimeout;

  globalThis.setInterval = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = origSetInterval(fn as TimerHandler, delay, ...args);
    activeIntervals.add(handle);
    return handle;
  }) as typeof setInterval;

  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    if (handle !== undefined) activeIntervals.delete(handle);
    return origClearInterval(handle);
  }) as typeof clearInterval;

  return {
    activeTimeouts,
    activeIntervals,
    restore: () => {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    },
  };
}

describe('RunEventStream', () => {
  let stream: RunEventStream;
  let tracker: HandleTracker;

  beforeEach(() => {
    MockEventSource.instances = [];
    MockWebSocket.instances = [];
    vi.useFakeTimers();
    tracker = instrumentTimers();
    vi.stubGlobal('EventSource', MockEventSource);
    stream = new RunEventStream();
  });

  afterEach(() => {
    stream.close();
    connectionManager.disconnect();
    tracker.restore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('establishes SSE connection on connect()', () => {
    stream.connect();
    vi.runAllTimers();
    expect(MockEventSource.instances.length).toBeGreaterThan(0);
  });

  it('registers and fires event listeners', () => {
    const callback = vi.fn();
    stream.on('run.created', callback);
    stream.connect();
    vi.runAllTimers();

    const source = MockEventSource.instances[0];
    source?.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({ seq: 1, event: { type: 'run.created', run: { id: 'test-1' } } }),
      }),
    );

    expect(callback).toHaveBeenCalledOnce();
  });

  it('supports health callbacks', () => {
    const healthCallback = vi.fn();
    stream.onHealth(healthCallback);
    stream.connect();
    vi.runAllTimers();

    expect(healthCallback).toHaveBeenCalled();
  });

  it('deduplicates events by sequence number', () => {
    const callback = vi.fn();
    stream.on('run.created', callback);
    stream.connect();
    vi.runAllTimers();

    const source = MockEventSource.instances[0];
    const envelope = { seq: 1, event: { type: 'run.created', run: { id: 'test-1' } } };
    source?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(envelope) }));
    source?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(envelope) }));

    expect(callback).toHaveBeenCalledOnce();
  });

  it('removes listeners with off()', () => {
    const callback = vi.fn();
    stream.on('run.created', callback);
    stream.off('run.created', callback);
    stream.connect();
    vi.runAllTimers();

    const source = MockEventSource.instances[0];
    source?.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({ seq: 1, event: { type: 'run.created', run: { id: 'test-1' } } }),
      }),
    );

    expect(callback).not.toHaveBeenCalled();
  });

  it('cleans up on close() with zero leaked handles', () => {
    stream.connect();
    vi.runAllTimers();
    stream.close();

    const callback = vi.fn();
    stream.on('run.created', callback);

    const source = MockEventSource.instances[0];
    source?.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({ seq: 1, event: { type: 'run.created', run: { id: 'test-1' } } }),
      }),
    );

    expect(callback).not.toHaveBeenCalled();
    expect(stream.isClosed()).toBe(true);
    expect(stream.hasActiveHandles()).toBe(false);
    expect(tracker.activeTimeouts.size).toBe(0);
    expect(tracker.activeIntervals.size).toBe(0);
    expect(connectionManager.getActiveResourceCount()).toEqual({
      healthSubscribers: 0,
      errorSubscribers: 0,
      hasEventSource: false,
      hasReconnectTimer: false,
    });
  });

  describe('cancellation and leak suite (HRD-153)', () => {
    it('aborts mid-SSE reconnect backoff, clears all timers, stops work, and reports AbortError', () => {
      const controller = new AbortController();
      const errors: Error[] = [];
      const events = vi.fn();

      stream = new RunEventStream('run-sse-1', {
        signal: controller.signal,
        onError: (err) => errors.push(err),
      });
      stream.on('run.metrics_updated', events);
      stream.connect();

      // Open initial connection, then trigger an error to schedule exponential backoff timer.
      vi.advanceTimersByTime(0);
      expect(MockEventSource.instances).toHaveLength(1);
      MockEventSource.instances[0].onerror?.(new Event('error'));

      // Backoff timer is now pending.
      expect(tracker.activeTimeouts.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      // Abort mid-stream while reconnect timer is pending.
      controller.abort('cancelled by user');

      expect(stream.isClosed()).toBe(true);
      expect(stream.hasActiveHandles()).toBe(false);
      expect(tracker.activeTimeouts.size).toBe(0);
      expect(tracker.activeIntervals.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(connectionManager.getActiveResourceCount()).toEqual({
        healthSubscribers: 0,
        errorSubscribers: 0,
        hasEventSource: false,
        hasReconnectTimer: false,
      });

      // Advancing time must not spawn any new EventSource producers.
      vi.advanceTimersByTime(60_000);
      expect(MockEventSource.instances).toHaveLength(1);
      expect(MockEventSource.instances[0].readyState).toBe(2);
      expect(events).not.toHaveBeenCalled();
      expect(errors.some((e) => e.name === 'AbortError' && e.message.includes('cancelled by user'))).toBe(true);
    });

    it('aborts mid-WebSocket stream without spawning fallback long-poll timers', () => {
      vi.stubGlobal('EventSource', undefined);
      vi.stubGlobal('WebSocket', MockWebSocket);

      const controller = new AbortController();
      const errors: Error[] = [];
      const received = vi.fn();

      stream = new RunEventStream('run-ws-1', {
        signal: controller.signal,
        onError: (err) => errors.push(err),
      });
      stream.on('run.status_changed', received);
      stream.connect();

      expect(MockWebSocket.instances).toHaveLength(1);
      const ws = MockWebSocket.instances[0];
      ws.open();

      controller.abort('ws cancelled');

      expect(ws.readyState).toBe(3);
      expect(stream.isClosed()).toBe(true);
      expect(stream.hasActiveHandles()).toBe(false);
      expect(tracker.activeIntervals.size).toBe(0);
      expect(tracker.activeTimeouts.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(received).not.toHaveBeenCalled();
      expect(errors.some((e) => e.name === 'AbortError')).toBe(true);
    });

    it('cancels in-flight worker pool fetch and poll interval mid-long-polling without late event delivery', async () => {
      vi.stubGlobal('EventSource', undefined);
      vi.stubGlobal('WebSocket', undefined);

      // Instrumented async producer/worker pool tracking active requests.
      const activeWorkers = new Set<number>();
      let nextWorkerId = 1;
      let abortedWorkers = 0;
      const pendingResolvers: Array<(resp: Response) => void> = [];

      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        const id = nextWorkerId++;
        activeWorkers.add(id);

        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => {
            abortedWorkers += 1;
            activeWorkers.delete(id);
            const abortErr = new Error('Fetch aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };

          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });

          pendingResolvers.push((resp) => {
            activeWorkers.delete(id);
            resolve(resp);
          });
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      const controller = new AbortController();
      const errors: Error[] = [];
      const delivered = vi.fn();

      stream = new RunEventStream('run-poll-1', {
        signal: controller.signal,
        onError: (err) => errors.push(err),
      });
      stream.on('run.completed', delivered);
      stream.connect();

      // Long-polling starts 1 active interval timer and 1 in-flight fetch worker.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(activeWorkers.size).toBe(1);
      expect(tracker.activeIntervals.size).toBe(1);

      // Abort mid-flight before the worker resolves.
      controller.abort('mid-poll abort');
      await Promise.resolve();
      await Promise.resolve();

      expect(abortedWorkers).toBe(1);
      expect(activeWorkers.size).toBe(0);
      expect(tracker.activeIntervals.size).toBe(0);
      expect(tracker.activeTimeouts.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(stream.hasActiveHandles()).toBe(false);
      expect(errors.some((e) => e.name === 'AbortError' && e.message.includes('mid-poll abort'))).toBe(true);

      // Even if a stale promise attempts to resolve late, no events are delivered and no new polls run.
      pendingResolvers[0]?.(
        new Response(
          JSON.stringify({ seq: 5, event: { type: 'run.completed', runId: 'run-poll-1', metrics: { seedCount: 1, duration: 1 } } }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
      vi.advanceTimersByTime(60_000);

      expect(delivered).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not allocate timers or sockets when given a pre-aborted signal', () => {
      const controller = new AbortController();
      controller.abort('already aborted');
      const errors: Error[] = [];

      stream = new RunEventStream('run-preaborted', {
        signal: controller.signal,
        onError: (err) => errors.push(err),
      });
      stream.connect();

      expect(MockEventSource.instances).toHaveLength(0);
      expect(tracker.activeTimeouts.size).toBe(0);
      expect(tracker.activeIntervals.size).toBe(0);
      expect(stream.isClosed()).toBe(true);
      expect(stream.hasActiveHandles()).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0].name).toBe('AbortError');
    });

    it('reports malformed payloads, HTTP poll failures, and exhausted SSE retries cleanly', async () => {
      const errors: Error[] = [];
      stream = new RunEventStream('run-err-1', { onError: (err) => errors.push(err) });
      stream.connect();
      vi.advanceTimersByTime(0);

      // 1. Malformed JSON message reports error instead of silently failing.
      MockEventSource.instances[0].onmessage?.(new MessageEvent('message', { data: '{bad-json' }));
      expect(errors.length).toBeGreaterThanOrEqual(1);

      // 2. Exhaust SSE max retries (3 errors) without leaking timers.
      MockEventSource.instances[0].onerror?.(new Event('error'));
      vi.advanceTimersByTime(1_000);
      MockEventSource.instances[1].onerror?.(new Event('error'));
      vi.advanceTimersByTime(2_000);
      MockEventSource.instances[2].onerror?.(new Event('error'));

      expect(connectionManager.shouldFallbackToPolling()).toBe(true);
      expect(tracker.activeTimeouts.size).toBe(0);
      expect(errors.some((e) => e.message.includes('maximum retries'))).toBe(true);
      stream.close();

      // 3. Long-poll HTTP 503 error reports error.
      vi.stubGlobal('EventSource', undefined);
      vi.stubGlobal('WebSocket', undefined);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('unavailable', { status: 503 })),
      );
      const pollErrors: Error[] = [];
      const pollStream = new RunEventStream('run-err-poll', {
        onError: (err) => pollErrors.push(err),
      });
      pollStream.connect();
      await Promise.resolve();
      await Promise.resolve();
      expect(pollErrors.some((e) => e.message.includes('503'))).toBe(true);
      pollStream.close();
      expect(tracker.activeIntervals.size).toBe(0);
    });

    it('leaks zero subscribers or timers across repeated connect and abort cycles', () => {
      for (let i = 0; i < 10; i++) {
        const controller = new AbortController();
        const s = new RunEventStream(`run-cycle-${i}`, { signal: controller.signal });
        s.on('run.created', () => {});
        s.onHealth(() => {});
        s.connect();
        vi.advanceTimersByTime(0);
        controller.abort(`cycle-${i}`);
        expect(s.hasActiveHandles()).toBe(false);
      }

      expect(tracker.activeTimeouts.size).toBe(0);
      expect(tracker.activeIntervals.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(connectionManager.getActiveResourceCount()).toEqual({
        healthSubscribers: 0,
        errorSubscribers: 0,
        hasEventSource: false,
        hasReconnectTimer: false,
      });
    });
  });
});

