import { NextResponse } from 'next/server';
import { redactMessage, safeErrorMessage } from './error-sanitizer';

export interface ApiSuccessResponse<T> {
  data: T;
  total?: number;
}

export interface ApiErrorResponse {
  error: string;
}

export function successResponse<T>(data: T, init?: { total?: number; status?: number }): NextResponse {
  const body: ApiSuccessResponse<T> = { data };
  if (init?.total !== undefined) {
    body.total = init.total;
  }
  return NextResponse.json(body, { status: init?.status ?? 200 });
}

/**
 * Standard error envelope `{ error: string }`.
 *
 * The message is run through the shared error sanitizer (#2553) on the way
 * out: callers frequently forward caught error text verbatim and raw errors
 * can embed secrets (tokens in URLs, `Authorization` values) or stack frames.
 * Non-secret text is preserved byte-for-byte, so existing user-visible
 * messages and route tests are unaffected — only secrets/stacks change.
 */
export function errorResponse(error: string, status: number = 500): NextResponse {
  return NextResponse.json({ error: redactMessage(error) } satisfies ApiErrorResponse, { status });
}

/**
 * Standard error envelope built from a caught value, for routes that would
 * otherwise inline `error.message` into the body. Runs the value through
 * `safeErrorMessage`, so `stack`, custom properties (axios `config.headers`,
 * `cause`) and secret-shaped text never reach the response; only the message
 * (plus an optional machine-readable `code`) is emitted.
 */
export function errorResponseFromError(
  error: unknown,
  status: number = 500,
  code?: string,
): NextResponse {
  const body: ApiErrorResponse & { code?: string } = { error: safeErrorMessage(error) };
  if (code !== undefined) body.code = code;
  return NextResponse.json(body, { status });
}

export function createdResponse<T>(data: T): NextResponse {
  return successResponse(data, { status: 201 });
}

export const status = {
  ok: 200,
  created: 201,
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  unprocessableEntity: 422,
  conflict: 409,
  internalError: 500,
  badGateway: 502,
  serviceUnavailable: 503,
} as const;