/**
 * Central error serialisation with secret sanitisation (#2553, HRD-093).
 *
 * Raw `Error` objects are dangerous at trust boundaries:
 * - Their `message` can embed environment-derived values. Upstash Redis REST
 *   URLs carry the API token in the path (`https://<db>.upstash.io/6379/<TOKEN>`),
 *   fetch/axios failures can echo `Authorization` headers, and misconfigured
 *   clients happily quote `DATABASE_URL`-style DSNs back to us.
 * - Their `stack` leaks absolute file paths and deployment layout.
 * - Custom properties (`error.config.headers.Authorization`, `error.cause`,
 *   `error.response.data`) are copied verbatim by anything that spreads or
 *   JSON-serialises the error.
 *
 * This module is the single place where that conversion happens so every
 * response body, log line and gateway console statement shares one policy:
 *
 * - `SECRET_PATTERNS` — the exported, documented table of secret shapes.
 * - `redactSecrets`   — applies the table (plus the shared `lib/redaction.ts`
 *                       patterns as a final safety net) to plain text.
 * - `serializeError`  — converts an `unknown` caught value into a plain object
 *                       holding ONLY allowlisted fields; `stack` can never
 *                       appear and unknown properties are never copied.
 * - `safeErrorMessage` — the string-only variant for routes that embed a
 *                       message in a response body or audit record.
 * - `logGatewayError` — the shared console shim used by the API gateway
 *                       modules so their error logs use the same serialiser.
 *
 * Every function is total: non-`Error` inputs (strings, plain objects, null,
 * undefined, arrays, values whose `toString` throws) are handled without
 * throwing, because a sanitizer that throws would take down the very error
 * path that needs it.
 *
 * The sanitizer deliberately does NOT weaken useful messages: a plain
 * `Error('Rate limit exceeded for principal user_123')` comes out byte-for-byte
 * identical, so existing route tests and operator-facing text stay stable —
 * only secrets and stack frames change.
 */

import { redactText, redactValue } from './redaction';

/**
 * Marker substituted for every detected secret. Matches the `'[REDACTED]'`
 * convention already used by `lib/redaction.ts` and `lib/logs/redaction.ts`
 * so operators see one consistent marker across responses, logs and artifacts.
 */
export const REDACTED = '[REDACTED]';

/** One entry of the exported secret-pattern table. */
export interface SecretPattern {
  /** Stable identifier (used by tests and coverage reports). */
  id: string;
  /** What this pattern catches and why it is considered secret. */
  description: string;
  /**
   * Global regex. Shared instances are safe here because
   * `String.prototype.replace` resets `lastIndex` for global patterns before
   * matching; never use `.test()`/`.exec()` on these directly.
   */
  pattern: RegExp;
  /**
   * Replacement template. `$1`/`$2` refer to captured prefixes that are kept
   * for readability (e.g. the `Bearer ` scheme word, the env-style key).
   */
  replacement: string;
}

/**
 * Secret shapes that must never reach an HTTP error response or a gateway log.
 *
 * Order matters and is intentional:
 * 1. Block-shaped secrets (private keys) are removed first so their base64
 *    body cannot partially match token patterns.
 * 2. Token shapes come next; `Bearer <token>` MUST run before the
 *    env-assignment pattern, otherwise `Authorization: Bearer xyz` would have
 *    only `Bearer` consumed as the value and leave the token dangling.
 * 3. URL-shaped secrets run last: the Upstash pattern removes the whole REST
 *    URL (host included, not just the path token) because the coordinator
 *    criterion for gateway logs is that the URL itself must not appear.
 *
 * After the table is applied, the shared `lib/redaction.ts` patterns run as a
 * final pass so any field-style secret they already know about is caught even
 * if it is not enumerated here.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    id: 'private-key-block',
    description:
      'PEM/OpenSSH private key blocks (RSA, EC, DSA, OPENSSH, PGP). The whole block is replaced; key material is high-entropy and never useful in a message.',
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    replacement: REDACTED,
  },
  {
    id: 'github-token',
    description:
      'GitHub tokens: classic (`ghp_`), OAuth (`gho_`), user-to-server (`ghu_`), server-to-server (`ghs_`), refresh (`ghr_`) and fine-grained PATs (`github_pat_`).',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: REDACTED,
  },
  {
    id: 'stripe-secret-key',
    description:
      'Stripe secret (`sk_live_`/`sk_test_`) and restricted (`rk_live_`/`rk_test_`) API keys.',
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
    replacement: REDACTED,
  },
  {
    id: 'slack-token',
    description: 'Slack bot/user/app/level-removed/level-removed tokens (`xoxb-`, `xoxa-`, `xoxp-`, `xoxr-`, `xoxs-`).',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: REDACTED,
  },
  {
    id: 'aws-access-key-id',
    description: 'AWS access key ids: long-lived (`AKIA…`) and temporary session keys (`ASIA…`).',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: REDACTED,
  },
  {
    id: 'jwt',
    description: 'JSON Web Tokens (`eyJ…header.eyJ…payload.signature`), commonly echoed by OIDC/OAuth failure messages.',
    pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replacement: REDACTED,
  },
  {
    id: 'npm-token',
    description: 'npm automation/access tokens (`npm_…`).',
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    id: 'upstash-rest-url',
    description:
      'Upstash Redis REST URLs embed the bearer token as the last path segment (`https://<db>.upstash.io/6379/<TOKEN>`). The entire URL is removed because gateway failure messages must not leak the endpoint nor the token.',
    pattern: /\bhttps?:\/\/[^\s]*upstash\.io[^\s]*/gi,
    replacement: REDACTED,
  },
  {
    id: 'url-credentials',
    description: 'Credentials embedded in URLs (`scheme://user:pass@host`), e.g. Postgres DSNs and webhook targets.',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi,
    replacement: '$1[REDACTED]@',
  },
  {
    id: 'bearer-token',
    description: 'HTTP auth scheme values (`Bearer <token>`). The scheme word is kept so the message still reads naturally.',
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1[REDACTED]',
  },
  {
    id: 'sensitive-env-assignment',
    description:
      'Env-style assignments whose key looks sensitive (`SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIAL|AUTHORIZATION|PRIVATE_KEY|SESSION_KEY|DSN` followed by `:` or `=`). The key is kept — knowing WHICH setting failed is the useful part — only the value is replaced. A leading word boundary is deliberately not required so prefixed keys such as `KV_REST_API_TOKEN=` still match.',
    pattern:
      /((?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|CREDENTIALS?|AUTHORIZATION|PRIVATE_KEY|SESSION_KEY|DSN)["']?\s*[:=]\s*["']?)((?:Bearer\s+)?[^\s"',;}&]+)/gi,
    replacement: '$1[REDACTED]',
  },
];

/**
 * Stack-trace frames (`    at fn (/path/file.ts:12:5)` or V8's paren-less
 * `    at /path/file.ts:12:5`) that end up inside a message when a caller
 * concatenates `error.stack` or a library embeds frames in the text. The
 * indentation requirement plus the trailing `:line:col` keeps normal prose
 * such as "    at least 5 items required" intact.
 */
const STACK_FRAME_LINE = /^[ \t]+at\s+.*(?:\(.+:\d+:\d+\)|:\d+:\d+)[ \t]*\r?$/gm;

/** Default cap for a serialised `message` field (see `serializeError`). */
export const DEFAULT_MAX_MESSAGE_LENGTH = 500;

/** Fields that must never be copied out of an error, even if allowlisted. */
const NEVER_SERIALIZE_FIELDS = new Set(['stack', 'cause']);

/**
 * Fields that `serializeError` is allowed to emit by default. Anything not
 * on this list (including `stack`, `cause`, `config`, `response`, custom
 * properties…) is dropped before it can reach a response or log.
 */
export const ALLOWED_ERROR_FIELDS = [
  'code',
  'status',
  'message',
  'name',
  'field',
  'details',
  'remediation',
  'requestId',
] as const;

/**
 * Applies every entry of {@link SECRET_PATTERNS} plus the shared
 * `lib/redaction.ts` patterns to `text`.
 *
 * Safe to call repeatedly: redacting already-redacted text is a no-op
 * (idempotent), because replacements never reintroduce a matching shape.
 * Never mangles text that contains no secret-shaped substring.
 */
export function redactSecrets(text: string): string {
  let result = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  // Final safety net: reuse the runtime redaction rules the rest of the app
  // already relies on (field-style assignments, token prefixes) so the two
  // tables can never drift apart silently.
  return redactText(result);
}

/**
 * Removes stack-trace frames from text, leaving ordinary messages untouched.
 * If nothing was removed the input is returned as-is, so multi-line messages
 * without frames keep their exact whitespace.
 */
export function stripStackFrames(text: string): string {
  const withoutFrames = text.replace(STACK_FRAME_LINE, '');
  if (withoutFrames === text) return text;
  // Frames left blank lines behind; collapse those and trim the dangling
  // newline, but only when frames were actually present (see early return).
  return withoutFrames.replace(/\n{2,}/g, '\n').trim();
}

/**
 * Full message sanitisation: secrets redacted, stack frames stripped.
 * No fallback, no truncation — used where the caller already has a string
 * and wants to preserve it verbatim apart from secrets/stacks.
 */
export function redactMessage(text: string): string {
  return stripStackFrames(redactSecrets(text));
}

/**
 * Extracts a human-readable message from any caught value without throwing:
 * `Error.message`, a plain string, a `message` property on a plain object
 * (e.g. parse results), or `String(value)` as a last resort. `null`,
 * `undefined` and un-stringifiable values yield `''` so the caller's
 * fallback applies.
 */
function extractMessage(error: unknown): string {
  if (error instanceof Error) {
    return typeof error.message === 'string' ? error.message : '';
  }
  if (typeof error === 'string') return error;
  if (error === null || error === undefined) return '';
  if ((typeof error === 'object' || typeof error === 'function') && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  try {
    return String(error);
  } catch {
    // Object with a null prototype or a throwing `toString` — the sanitizer
    // must never throw, so fall back to the caller-provided fallback text.
    return '';
  }
}

/**
 * Returns a safe, single-line-of-intent message for `error`.
 *
 * Non-secret text is preserved byte-for-byte (a plain
 * `Error('Rate limit exceeded for principal user_123')` comes back unchanged)
 * so existing route tests and user-visible strings stay stable. Only secrets
 * and stack frames are altered. Falls back to `fallback` when the value
 * carries no message (null, undefined, empty message, un-stringifiable).
 */
export function safeErrorMessage(error: unknown, fallback: string = 'An unexpected error occurred.'): string {
  const message = extractMessage(error);
  if (!message) return fallback;
  return redactMessage(message);
}

/** Truncates to `maxLength` characters; used for the serialised `message`. */
function truncateMessage(text: string, maxLength: number): string {
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

/**
 * Recursively drops `stack` keys. Applied to allowlisted object fields (such
 * as `details`) after `redactValue` has redacted inline secrets, because
 * "stack never included" must hold for nested payloads too.
 */
function dropStackKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropStackKeys);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'stack') continue;
      result[key] = dropStackKeys(item);
    }
    return result;
  }
  return value;
}

/**
 * Sanitises a single allowlisted field value copied from an error object:
 * strings are message-sanitised, primitives pass through, and objects are
 * deep-redacted with `stack` keys removed. Functions/symbols/undefined are
 * omitted (returned as `undefined`) rather than stringified, so they cannot
 * smuggle arbitrary data into the output.
 */
function sanitizeAllowlistedValue(value: unknown): unknown {
  if (typeof value === 'string') return redactMessage(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.map(sanitizeAllowlistedValue);
  if (typeof value === 'object') return dropStackKeys(redactValue(value));
  return undefined;
}

/** Options for {@link serializeError}. */
export interface SerializeErrorOptions {
  /** Explicit `code` to attach; wins over any `code` property on the error. */
  code?: string;
  /** Explicit HTTP `status` to attach; wins over any `status` on the error. */
  status?: number;
  /**
   * Override the allowlist. `stack` and `cause` remain excluded regardless —
   * this is a sanitizer, not a formatter.
   */
  allowlist?: readonly string[];
  /** Truncation cap for `message` (default {@link DEFAULT_MAX_MESSAGE_LENGTH}). */
  maxLength?: number;
}

/**
 * Converts any caught value into a plain object containing ONLY allowlisted
 * fields ({@link ALLOWED_ERROR_FIELDS} by default):
 *
 * - `message` — extracted via {@link safeErrorMessage}, stack frames stripped,
 *   secrets redacted, truncated to `maxLength`.
 * - `stack` is NEVER emitted; unknown/custom properties (`config.headers`,
 *   `cause`, `response`, `custom`…) are never copied.
 * - Non-object inputs (string, number, null, undefined, array) are handled
 *   without throwing.
 *
 * This is the one place error serialisation is decided, so responses, logs
 * and gateway consoles cannot diverge.
 */
export function serializeError(error: unknown, options: SerializeErrorOptions = {}): Record<string, unknown> {
  const allowlist = new Set<string>(options.allowlist ?? ALLOWED_ERROR_FIELDS);
  for (const forbidden of NEVER_SERIALIZE_FIELDS) {
    allowlist.delete(forbidden);
  }

  const maxLength = options.maxLength ?? DEFAULT_MAX_MESSAGE_LENGTH;
  const source: Record<string, unknown> =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const result: Record<string, unknown> = {};

  for (const field of allowlist) {
    if (field === 'message') {
      result.message = truncateMessage(safeErrorMessage(error), maxLength);
      continue;
    }
    if (field === 'name') {
      // `name` usually lives on the prototype, so read it as a property
      // instead of requiring an own property.
      const name = typeof source.name === 'string' ? source.name : error instanceof Error ? error.name : undefined;
      if (typeof name === 'string' && name) result.name = redactSecrets(name);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      const sanitized = sanitizeAllowlistedValue(source[field]);
      if (sanitized !== undefined) result[field] = sanitized;
    }
  }

  // Explicit options win over whatever the error object carried.
  if (options.code !== undefined && allowlist.has('code')) result.code = options.code;
  if (options.status !== undefined && allowlist.has('status')) result.status = options.status;

  return result;
}

/**
 * Logs `error` through {@link serializeError} while keeping the caller's log
 * scope prefix and level byte-for-byte identical to the previous
 * `console.*(scope, error)` calls. Used by the API gateway modules
 * (AbuseDetector, IPReputation, AdaptiveThrottler) so their console output
 * can never carry a stack trace, an Upstash URL or an Authorization header —
 * only the allowlisted, redacted fields.
 */
export function logGatewayError(scope: string, error: unknown, level: 'error' | 'warn' = 'error'): void {
  const payload = serializeError(error);
  if (level === 'warn') {
    console.warn(scope, payload);
  } else {
    console.error(scope, payload);
  }
}
