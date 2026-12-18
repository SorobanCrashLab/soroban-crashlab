/**
 * POST /api/graphql (#2254)
 *
 * Primary GraphQL endpoint for queries and mutations. Validation, depth and
 * complexity limits, caching and execution all live in the gateway module;
 * this route only handles HTTP framing. Subscriptions go to
 * `/api/graphql/stream` (SSE).
 */

import { NextResponse } from 'next/server';
import { createGraphQLGateway } from '@/integrations/graphql/gateway';
import { createInMemoryGatewayDataSource } from '@/integrations/graphql/types';
import { GRAPHQL_SDL } from '@/integrations/graphql/schema';

// Process-lifetime gateway until the real data source is wired in, matching
// the pattern used by the other integration routes in this app.
let gateway: ReturnType<typeof createGraphQLGateway> | null = null;

export function getGraphQLGateway(): ReturnType<typeof createGraphQLGateway> {
  if (!gateway) {
    gateway = createGraphQLGateway({ dataSource: createInMemoryGatewayDataSource() });
  }
  return gateway;
}

/** GET returns the SDL so codegen and tooling can fetch it directly. */
export async function GET(): Promise<Response> {
  return new Response(GRAPHQL_SDL, {
    status: 200,
    headers: {
      'Content-Type': 'application/graphql; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  let payload: { query?: unknown; variables?: unknown; operationName?: unknown };
  try {
    payload = (await request.json()) as typeof payload;
  } catch {
    return NextResponse.json(
      { errors: [{ message: 'Request body must be valid JSON.' }] },
      { status: 400 },
    );
  }

  if (!payload || typeof payload.query !== 'string') {
    return NextResponse.json(
      { errors: [{ message: 'Request body must include a "query" string.' }] },
      { status: 400 },
    );
  }

  const variables =
    payload.variables && typeof payload.variables === 'object' && !Array.isArray(payload.variables)
      ? (payload.variables as Record<string, unknown>)
      : null;
  const operationName = typeof payload.operationName === 'string' ? payload.operationName : null;

  const result = await getGraphQLGateway().execute({
    query: payload.query,
    variables,
    operationName,
    signal: request.signal,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.cached ? { 'X-GraphQL-Cache': 'HIT' } : undefined,
  });
}
