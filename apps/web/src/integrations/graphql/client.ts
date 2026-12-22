/**
 * Tiny typed GraphQL HTTP client for dashboard/CLI callers (#2254).
 *
 * Intentionally dependency-free: it wraps `fetch`, attaches JSON + optional
 * bearer headers, and turns GraphQL errors into a typed `GraphQLClientError`.
 */

export interface GraphQLClientOptions {
  endpoint?: string;
  fetchImpl?: typeof fetch;
  getToken?: () => string | null | undefined | Promise<string | null | undefined>;
  headers?: Record<string, string>;
}

export interface GraphQLClientErrorDetail {
  message: string;
  path?: ReadonlyArray<string | number>;
  extensions?: Record<string, unknown>;
}

export class GraphQLClientError extends Error {
  readonly errors: GraphQLClientErrorDetail[];
  readonly status: number;

  constructor(errors: GraphQLClientErrorDetail[], status: number) {
    super(errors[0]?.message ?? `GraphQL request failed with status ${status}`);
    this.name = 'GraphQLClientError';
    this.status = status;
    this.errors = errors;
  }
}

export interface GraphQLRequestOptions {
  variables?: Record<string, unknown>;
  operationName?: string;
  signal?: AbortSignal;
}

interface GraphQLResponseBody<T> {
  data?: T | null;
  errors?: GraphQLClientErrorDetail[];
}

export function createGraphQLClient(options: GraphQLClientOptions = {}) {
  const endpoint = options.endpoint ?? '/api/graphql';
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(
    query: string,
    requestOptions: GraphQLRequestOptions = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };
    const token = await options.getToken?.();
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        query,
        ...(requestOptions.variables ? { variables: requestOptions.variables } : {}),
        ...(requestOptions.operationName ? { operationName: requestOptions.operationName } : {}),
      }),
      signal: requestOptions.signal,
    });

    let payload: GraphQLResponseBody<T> | undefined;
    try {
      payload = (await response.json()) as GraphQLResponseBody<T>;
    } catch {
      payload = undefined;
    }

    if (payload?.errors && payload.errors.length > 0) {
      throw new GraphQLClientError(payload.errors, response.status);
    }
    if (!response.ok) {
      throw new GraphQLClientError(
        [{ message: `GraphQL request failed with status ${response.status}` }],
        response.status,
      );
    }
    if (payload?.data === undefined || payload.data === null) {
      throw new GraphQLClientError([{ message: 'GraphQL response contained no data.' }], response.status);
    }
    return payload.data;
  }

  return { request };
}
