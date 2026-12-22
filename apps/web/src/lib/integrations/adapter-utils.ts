export function createAbortSignal(timeoutMs: number | undefined): AbortSignal | undefined {
  if (!timeoutMs || timeoutMs <= 0) {
    return undefined;
  }

  if (typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal) {
    return AbortSignal.timeout(timeoutMs);
  }

  const controller = new AbortController();
  setTimeout(() => controller.abort(), timeoutMs);
  return controller.signal;
}

export type AdapterHealthState = 'healthy' | 'degraded' | 'unhealthy';

export interface AdapterHealth {
  state: AdapterHealthState;
  checkedAt: string;
  latencyMs: number;
  message: string;
  circuitOpen: boolean;
}

export interface CircuitBreakerOptions {
  /** Consecutive failures before opening the circuit. */
  failureThreshold: number;
  /** How long to wait before allowing a recovery probe (ms). */
  cooldownMs: number;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

/**
 * Small circuit breaker for provider adapters.
 * - opens after `failureThreshold` consecutive failures
 * - moves to half-open after `cooldownMs` to allow recovery
 * - closes on a successful probe
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  readonly failureThreshold: number;
  readonly cooldownMs: number;

  constructor(options: CircuitBreakerOptions) {
    this.failureThreshold = Math.max(1, options.failureThreshold);
    this.cooldownMs = Math.max(0, options.cooldownMs);
  }

  state(now = Date.now()): CircuitState {
    if (this.openedAt === null) return 'closed';
    if (now - this.openedAt >= this.cooldownMs) return 'half_open';
    return 'open';
  }

  canAttempt(now = Date.now()): boolean {
    return this.state(now) !== 'open';
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
  }

  recordFailure(now = Date.now()): void {
    this.failures += 1;
    if (this.failures >= this.failureThreshold) {
      this.openedAt = now;
    }
  }

  snapshot(now = Date.now()): { state: CircuitState; failures: number } {
    return { state: this.state(now), failures: this.failures };
  }
}

export interface ProviderHealthCheckOptions {
  /** Absolute URL to probe. */
  url: string;
  /** Bearer token / credential to validate. */
  token?: string;
  /** Bounded timeout in ms. */
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  circuitBreaker?: CircuitBreaker;
  now?: () => number;
}

function isCredentialValid(token: string | undefined): boolean {
  if (token === undefined) return false;
  const trimmed = token.trim();
  // Must be non-empty and not a placeholder.
  return trimmed.length >= 8 && !/^(\*+|changeme|todo|replace_me)$/i.test(trimmed);
}

/**
 * Perform a real, bounded health check against a provider endpoint.
 * Never reports healthy without contacting the provider.
 */
export async function checkProviderHealth(options: ProviderHealthCheckOptions): Promise<AdapterHealth> {
  const now = options.now ?? (() => Date.now());
  const checkedAt = new Date(now()).toISOString();
  const started = now();
  const breaker = options.circuitBreaker;

  if (!isCredentialValid(options.token)) {
    return {
      state: 'unhealthy',
      checkedAt,
      latencyMs: 0,
      message: 'Missing or invalid credentials; provider health cannot be verified.',
      circuitOpen: breaker ? breaker.state(now()) === 'open' : false,
    };
  }

  if (breaker && !breaker.canAttempt(now())) {
    return {
      state: 'degraded',
      checkedAt,
      latencyMs: 0,
      message: 'Circuit breaker open; provider health check skipped until cooldown elapses.',
      circuitOpen: true,
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, options.timeoutMs);
  try {
    const response = await fetchImpl(options.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${options.token!.trim()}`, Accept: 'application/json' },
      signal: createAbortSignal(timeoutMs),
    });
    const latencyMs = Math.max(0, now() - started);
    if (response.ok) {
      breaker?.recordSuccess();
      return { state: 'healthy', checkedAt, latencyMs, message: `Provider responded ${response.status}.`, circuitOpen: false };
    }
    // Auth failures are unhealthy (bad credentials), 5xx are degraded.
    breaker?.recordFailure(now());
    if (response.status === 401 || response.status === 403) {
      return { state: 'unhealthy', checkedAt, latencyMs, message: `Provider rejected credentials (HTTP ${response.status}).`, circuitOpen: breaker?.state(now()) === 'open' };
    }
    return { state: 'degraded', checkedAt, latencyMs, message: `Provider returned HTTP ${response.status}.`, circuitOpen: breaker?.state(now()) === 'open' };
  } catch (error) {
    breaker?.recordFailure(now());
    const latencyMs = Math.max(0, now() - started);
    const msg = error instanceof Error ? error.message : String(error);
    return { state: 'degraded', checkedAt, latencyMs, message: `Provider health check failed: ${msg}`, circuitOpen: breaker?.state(now()) === 'open' };
  }
}
