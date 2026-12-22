/**
 * Machine-readable error code catalog.
 *
 * Each entry is a triplet of:
 *   code        — stable string clients can switch on (never renamed after release)
 *   message     — default human-readable description (may be overridden at call-site)
 *   httpStatus  — the HTTP status code this error class maps to
 *
 * Rules:
 *   - Codes are SCREAMING_SNAKE_CASE, globally unique, never deleted.
 *   - Add new entries at the bottom of the relevant section.
 *   - httpStatus must be in the 4xx–5xx range.
 *
 * Issue #1387: establishes the catalog; three routes migrate as exemplars.
 * Fleet-wide rollout is follow-up work.
 *
 * Naming convention (proposed for maintainer ratification in PR):
 *   <RESOURCE>_<CONDITION>
 *   e.g. RUN_NOT_FOUND, WEBHOOK_DELIVERY_NOT_FOUND, ARTIFACT_INVALID_BUNDLE
 */

export interface ErrorCatalogEntry {
  readonly code: string;
  readonly message: string;
  readonly httpStatus: number;
}

/**
 * Frozen catalog — iterate with Object.values(ERROR_CODES).
 * The `as const` + `satisfies` combo keeps each entry fully typed while
 * preventing accidental mutation at runtime.
 */
export const ERROR_CODES = Object.freeze({
  // -------------------------------------------------------------------------
  // Generic / cross-cutting
  // -------------------------------------------------------------------------
  INTERNAL_ERROR: {
    code: 'INTERNAL_ERROR',
    message: 'An unexpected error occurred.',
    httpStatus: 500,
  },
  VALIDATION_ERROR: {
    code: 'VALIDATION_ERROR',
    message: 'Request validation failed.',
    httpStatus: 400,
  },
  NOT_FOUND: {
    code: 'NOT_FOUND',
    message: 'The requested resource was not found.',
    httpStatus: 404,
  },
  UNAUTHORIZED: {
    code: 'UNAUTHORIZED',
    message: 'Authentication is required.',
    httpStatus: 401,
  },
  FORBIDDEN: {
    code: 'FORBIDDEN',
    message: 'You do not have permission to perform this action.',
    httpStatus: 403,
  },
  CURSOR_MISMATCH: {
    code: 'CURSOR_MISMATCH',
    message: 'Cursor does not match this query\'s sort/filter; restart pagination from page 1.',
    httpStatus: 400,
  },

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------
  RUN_NOT_FOUND: {
    code: 'RUN_NOT_FOUND',
    message: 'Run not found.',
    httpStatus: 404,
  },
  RUN_ID_REQUIRED: {
    code: 'RUN_ID_REQUIRED',
    message: 'Run ID is required.',
    httpStatus: 400,
  },
  RUN_UPSTREAM_ERROR: {
    code: 'RUN_UPSTREAM_ERROR',
    message: 'Upstream error fetching run.',
    httpStatus: 502,
  },

  // -------------------------------------------------------------------------
  // Webhook delivery
  // -------------------------------------------------------------------------
  WEBHOOK_DELIVERY_NOT_FOUND: {
    code: 'WEBHOOK_DELIVERY_NOT_FOUND',
    message: 'Webhook delivery record not found.',
    httpStatus: 404,
  },
  WEBHOOK_DELIVERY_ID_REQUIRED: {
    code: 'WEBHOOK_DELIVERY_ID_REQUIRED',
    message: 'Field "id" is required.',
    httpStatus: 400,
  },

  // -------------------------------------------------------------------------
  // Artifact validation
  // -------------------------------------------------------------------------
  ARTIFACT_INVALID_BUNDLE: {
    code: 'ARTIFACT_INVALID_BUNDLE',
    message: 'The submitted artifact bundle failed validation.',
    httpStatus: 422,
  },
  ARTIFACT_MISSING_BUNDLE_FIELD: {
    code: 'ARTIFACT_MISSING_BUNDLE_FIELD',
    message: 'Missing "bundle" field in request body.',
    httpStatus: 400,
  },
  ARTIFACT_PAYLOAD_TOO_LARGE: {
    code: 'ARTIFACT_PAYLOAD_TOO_LARGE',
    message: 'Request body exceeds the allowed size limit.',
    httpStatus: 413,
  },
  ARTIFACT_INVALID_JSON: {
    code: 'ARTIFACT_INVALID_JSON',
    message: 'Invalid JSON in request body.',
    httpStatus: 400,
  },

  // -------------------------------------------------------------------------
  // Outbound integrations (#1633)
  // -------------------------------------------------------------------------
  INTEGRATION_TIMEOUT: {
    code: 'INTEGRATION_TIMEOUT',
    message: 'The third-party service did not respond in time.',
    httpStatus: 504,
  },
  INTEGRATION_UNAVAILABLE: {
    code: 'INTEGRATION_UNAVAILABLE',
    message: 'The third-party service could not be reached.',
    httpStatus: 502,
  },

  // -------------------------------------------------------------------------
  // Upload ingestion (#1636)
  // -------------------------------------------------------------------------
  UPLOAD_REJECTED: {
    code: 'UPLOAD_REJECTED',
    message: 'The uploaded file failed ingestion validation.',
    httpStatus: 422,
  },

  // -------------------------------------------------------------------------
  // Idempotency (#1634)
  // -------------------------------------------------------------------------
  IDEMPOTENCY_KEY_INVALID: {
    code: 'IDEMPOTENCY_KEY_INVALID',
    message: 'The Idempotency-Key header is malformed.',
    httpStatus: 400,
  },
  IDEMPOTENCY_KEY_REUSED: {
    code: 'IDEMPOTENCY_KEY_REUSED',
    message: 'This Idempotency-Key was already used with a different request payload.',
    httpStatus: 422,
  },

  // -------------------------------------------------------------------------
  // CI regression results ingest (#1890)
  // -------------------------------------------------------------------------
  CI_RESULT_CONFLICT: {
    code: 'CI_RESULT_CONFLICT',
    message: 'A different result was already recorded for this commit and suite run.',
    httpStatus: 409,
  },
  CI_REPOSITORY_NOT_ALLOWED: {
    code: 'CI_REPOSITORY_NOT_ALLOWED',
    message: 'Results are only accepted from the configured repository.',
    httpStatus: 403,
  },
  RATE_LIMITED: {
    code: 'RATE_LIMITED',
    message: 'Too many requests. Retry after the window resets.',
    httpStatus: 429,
  },

  // -------------------------------------------------------------------------
  // Capacity: quotas and scheduling windows (#1904)
  // -------------------------------------------------------------------------
  QUOTA_EXCEEDED: {
    code: 'QUOTA_EXCEEDED',
    message: 'This request would exceed a capacity quota for its scope.',
    httpStatus: 429,
  },
  SCHEDULING_WINDOW_CLOSED: {
    code: 'SCHEDULING_WINDOW_CLOSED',
    message: 'The scheduling window for this campaign class is closed.',
    httpStatus: 403,
  },
  QUOTA_OVERRIDE_FORBIDDEN: {
    code: 'QUOTA_OVERRIDE_FORBIDDEN',
    message: 'Only maintainers may override capacity quotas.',
    httpStatus: 403,
  },

  // -------------------------------------------------------------------------
  // Campaign state machine (#2526)
  // -------------------------------------------------------------------------
  CAMPAIGN_TRANSITION_NOT_ALLOWED: {
    code: 'CAMPAIGN_TRANSITION_NOT_ALLOWED',
    message: 'The campaign cannot move to that status from its current status.',
    httpStatus: 409,
  },

  // -------------------------------------------------------------------------
  // Audit integrity (#2523)
  // -------------------------------------------------------------------------
  AUDIT_INTEGRITY_CONFLICT: {
    code: 'AUDIT_INTEGRITY_CONFLICT',
    message: 'The audit log does not verify against its current anchor; refusing to sign a new checkpoint.',
    httpStatus: 409,
  },
} as const) satisfies Record<string, ErrorCatalogEntry>;

export type ErrorCode = keyof typeof ERROR_CODES;

/**
 * Returns a NextResponse with the standard error envelope, including the
 * machine-readable `code` field alongside the human-readable `error` message.
 *
 * The `message` parameter is optional — when omitted the catalog default is used.
 *
 * Shape emitted:
 *   { error: string, code: string }
 *
 * This is an additive field on the existing `{ error: string }` envelope and
 * is non-breaking for clients that only read `error`.
 */
import { NextResponse } from 'next/server';

export interface CodedErrorEnvelope {
  error: string;
  code: string;
}

export function codedErrorResponse(
  errorCode: ErrorCode,
  message?: string,
): NextResponse<CodedErrorEnvelope> {
  const entry = ERROR_CODES[errorCode];
  return NextResponse.json(
    {
      error: message ?? entry.message,
      code: entry.code,
    } satisfies CodedErrorEnvelope,
    { status: entry.httpStatus },
  );
}
