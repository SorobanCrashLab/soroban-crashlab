/**
 * POST /api/graphql/stream (#2254)
 *
 * Server-Sent Events transport for GraphQL subscriptions. Each SSE `next`
 * event carries a GraphQL ExecutionResult; `complete` ends the stream. Client
 * disconnects abort the request signal, which closes the subscription
 * iterator so no listener leaks.
 */

import { NextResponse } from 'next/server';
import { getGraphQLGateway } from '../route';
import type { GraphQLHttpResult } from '@/integrations/graphql/gateway';
import type { ExecutionResult } from 'graphql';

export const dynamic = 'force-dynamic';

function isAsyncIterable(value: unknown): value is AsyncIterableIterator<ExecutionResult> {
  return Boolean(value && typeof value === 'object' && Symbol.asyncIterator in (value as object));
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

  const result = await getGraphQLGateway().subscribe({
    query: payload.query,
    variables:
      payload.variables && typeof payload.variables === 'object' && !Array.isArray(payload.variables)
        ? (payload.variables as Record<string, unknown>)
        : null,
    operationName: typeof payload.operationName === 'string' ? payload.operationName : null,
    signal: request.signal,
  });

  if (!isAsyncIterable(result)) {
    const httpResult = result as GraphQLHttpResult;
    return NextResponse.json(httpResult.body, { status: httpResult.status });
  }

  const iterator = result;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      const onAbort = () => {
        void iterator.return?.();
      };
      request.signal.addEventListener('abort', onAbort);

      try {
        while (!request.signal.aborted) {
          const next = await iterator.next();
          if (next.done) break;
          send('next', next.value);
        }
        send('complete', {});
      } catch (error) {
        send('error', {
          errors: [{ message: error instanceof Error ? error.message : String(error) }],
        });
      } finally {
        request.signal.removeEventListener('abort', onAbort);
        controller.close();
      }
    },
    cancel() {
      void iterator.return?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
