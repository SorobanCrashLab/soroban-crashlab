/**
 * Per-endpoint circuit breaker (#2200).
 *
 * Protects failing receivers (and the worker's retry budget) from a retry
 * storm. State is tracked per endpoint:
 *
 *   closed --failureThreshold failures--> open
 *   open --resetTimeoutMs elapsed--> half-open (limited probe calls)
 *   half-open --successThreshold successes--> closed
 *   half-open --any failure--> open (timer restarted)
 */

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerConfig {
  /** Consecutive failures in the closed state that trip the breaker. */
  failureThreshold: number;
  /** Time the breaker stays open before allowing probe calls. */
  resetTimeoutMs: number;
  /** Concurrent/total probe calls allowed while half-open. */
  halfOpenMaxCalls: number;
  /** Successful probes required to close the breaker again. */
  successThreshold: number;
}

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 5,
  resetTimeoutMs: 60_000,
  halfOpenMaxCalls: 3,
  successThreshold: 2,
};

export interface CircuitSnapshot {
  endpoint: string;
  state: CircuitState;
  consecutiveFailures: number;
  openedAt?: string;
  halfOpenAttemptsInFlight: number;
  halfOpenSuccesses: number;
  nextRetryAt?: string;
}

interface EndpointState {
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs?: number;
  halfOpenAttemptsInFlight: number;
  halfOpenSuccesses: number;
}

export interface CircuitAttemptDecision {
  allowed: boolean;
  state: CircuitState;
  /** When blocked, milliseconds until the breaker may allow a probe. */
  retryAfterMs?: number;
}

export class CircuitBreaker {
  private readonly config: CircuitBreakerConfig;
  private readonly now: () => number;
  private readonly endpoints = new Map<string, EndpointState>();

  constructor(
    config: Partial<CircuitBreakerConfig> = {},
    now: () => number = () => Date.now(),
  ) {
    this.config = { ...DEFAULT_CIRCUIT_BREAKER_CONFIG, ...config };
    if (this.config.failureThreshold < 1) {
      throw new Error('failureThreshold must be >= 1');
    }
    if (this.config.successThreshold < 1) {
      throw new Error('successThreshold must be >= 1');
    }
    if (this.config.halfOpenMaxCalls < 1) {
      throw new Error('halfOpenMaxCalls must be >= 1');
    }
    this.now = now;
  }

  private stateFor(endpoint: string): EndpointState {
    let state = this.endpoints.get(endpoint);
    if (!state) {
      state = {
        state: 'closed',
        consecutiveFailures: 0,
        halfOpenAttemptsInFlight: 0,
        halfOpenSuccesses: 0,
      };
      this.endpoints.set(endpoint, state);
    }
    return state;
  }

  private refresh(endpoint: string): EndpointState {
    const state = this.stateFor(endpoint);
    if (
      state.state === 'open' &&
      state.openedAtMs !== undefined &&
      this.now() - state.openedAtMs >= this.config.resetTimeoutMs
    ) {
      state.state = 'half-open';
      state.halfOpenAttemptsInFlight = 0;
      state.halfOpenSuccesses = 0;
    }
    return state;
  }

  /** Ask whether a delivery attempt may proceed. Claims a half-open probe slot. */
  canAttempt(endpoint: string): CircuitAttemptDecision {
    const state = this.refresh(endpoint);
    if (state.state === 'closed') {
      return { allowed: true, state: 'closed' };
    }
    if (state.state === 'open') {
      const elapsed = this.now() - (state.openedAtMs ?? 0);
      return {
        allowed: false,
        state: 'open',
        retryAfterMs: Math.max(0, this.config.resetTimeoutMs - elapsed),
      };
    }
    // half-open
    if (state.halfOpenAttemptsInFlight >= this.config.halfOpenMaxCalls) {
      return { allowed: false, state: 'half-open', retryAfterMs: 0 };
    }
    state.halfOpenAttemptsInFlight += 1;
    return { allowed: true, state: 'half-open' };
  }

  recordSuccess(endpoint: string): void {
    const state = this.refresh(endpoint);
    if (state.state === 'half-open') {
      state.halfOpenAttemptsInFlight = Math.max(0, state.halfOpenAttemptsInFlight - 1);
      state.halfOpenSuccesses += 1;
      if (state.halfOpenSuccesses >= this.config.successThreshold) {
        state.state = 'closed';
        state.consecutiveFailures = 0;
        state.halfOpenSuccesses = 0;
        state.halfOpenAttemptsInFlight = 0;
        state.openedAtMs = undefined;
      }
      return;
    }
    if (state.state === 'closed') {
      state.consecutiveFailures = 0;
    }
  }

  recordFailure(endpoint: string): void {
    const state = this.refresh(endpoint);
    if (state.state === 'half-open') {
      this.trip(state);
      return;
    }
    if (state.state === 'open') {
      // Already open: restart the timer so a late failure doesn't shorten it.
      state.openedAtMs = this.now();
      return;
    }
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= this.config.failureThreshold) {
      this.trip(state);
    }
  }

  private trip(state: EndpointState): void {
    state.state = 'open';
    state.openedAtMs = this.now();
    state.halfOpenAttemptsInFlight = 0;
    state.halfOpenSuccesses = 0;
    if (state.consecutiveFailures < this.config.failureThreshold) {
      state.consecutiveFailures = this.config.failureThreshold;
    }
  }

  getState(endpoint: string): CircuitState {
    return this.refresh(endpoint).state;
  }

  snapshot(endpoint: string): CircuitSnapshot {
    const state = this.refresh(endpoint);
    return {
      endpoint,
      state: state.state,
      consecutiveFailures: state.consecutiveFailures,
      openedAt:
        state.openedAtMs === undefined ? undefined : new Date(state.openedAtMs).toISOString(),
      halfOpenAttemptsInFlight: state.halfOpenAttemptsInFlight,
      halfOpenSuccesses: state.halfOpenSuccesses,
      nextRetryAt:
        state.state === 'open' && state.openedAtMs !== undefined
          ? new Date(state.openedAtMs + this.config.resetTimeoutMs).toISOString()
          : undefined,
    };
  }

  reset(endpoint?: string): void {
    if (endpoint === undefined) {
      this.endpoints.clear();
    } else {
      this.endpoints.delete(endpoint);
    }
  }
}
