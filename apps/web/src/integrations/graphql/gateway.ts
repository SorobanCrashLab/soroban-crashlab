/**
 * GraphQL gateway orchestrator (#2254).
 *
 * One `createGraphQLGateway` instance owns the schema, limits, query cache and
 * pub/sub; `execute` handles a single HTTP request end to end:
 *
 *   parse -> validate -> limits -> cache -> execute -> cache store
 *
 * and `subscribe` validates a subscription document and returns an async
 * iterator of execution results for SSE transport.
 */

import {
  GraphQLError,
  execute as graphqlExecute,
  getOperationAST,
  parse,
  subscribe as graphqlSubscribe,
  validate,
  type DocumentNode,
  type ExecutionResult,
  type GraphQLSchema,
} from 'graphql';
import { buildCacheKey, createQueryCache, type QueryCache } from './cache';
import { createGatewayContext, type GatewayContext } from './context';
import {
  DEFAULT_QUERY_LIMITS,
  QueryLimitError,
  assertWithinLimits,
  type QueryLimits,
} from './limits';
import { createPubSub, type PubSub } from './pubsub';
import { createGatewaySchema } from './schema';
import type { GatewayDataSource, UserRecord } from './types';

export interface GraphQLGatewayOptions {
  dataSource: GatewayDataSource;
  limits?: Partial<QueryLimits>;
  cache?: QueryCache | null;
  pubsub?: PubSub;
  defaultUser?: UserRecord | null;
  schema?: GraphQLSchema;
}

export interface GraphQLRequestInput {
  query: string;
  variables?: Record<string, unknown> | null;
  operationName?: string | null;
  user?: UserRecord | null;
  signal?: AbortSignal;
}

export interface GraphQLHttpResult {
  status: number;
  body: ExecutionResult | { errors: FormattedGraphQLError[] };
  cached?: boolean;
}

export interface FormattedGraphQLError {
  message: string;
  path?: ReadonlyArray<string | number>;
  extensions?: Record<string, unknown>;
}

export function formatGraphQLError(error: unknown): FormattedGraphQLError {
  if (error instanceof GraphQLError) {
    return {
      message: error.message,
      ...(error.path ? { path: error.path } : {}),
      ...(error.extensions && Object.keys(error.extensions).length > 0
        ? { extensions: error.extensions }
        : {}),
    };
  }
  return { message: error instanceof Error ? error.message : String(error) };
}

function errorResult(
  status: number,
  errors: readonly unknown[],
): GraphQLHttpResult {
  return { status, body: { errors: errors.map(formatGraphQLError) } };
}

export interface ParsedAndValidated {
  document: DocumentNode;
  operation: ReturnType<typeof getOperationAST>;
}

const MAX_VALIDATION_ERRORS = 20;

export function createGraphQLGateway(options: GraphQLGatewayOptions) {
  const limits: QueryLimits = { ...DEFAULT_QUERY_LIMITS, ...(options.limits ?? {}) };
  const schema = options.schema ?? createGatewaySchema({ limits });
  const pubsub = options.pubsub ?? createPubSub();
  const cache = options.cache === undefined ? createQueryCache() : options.cache;

  function prepare(input: GraphQLRequestInput): ParsedAndValidated | GraphQLHttpResult {
    if (typeof input.query !== 'string' || input.query.trim() === '') {
      return errorResult(400, [new GraphQLError('A GraphQL query string is required.')]);
    }
    if (input.query.length > limits.maxQueryLength) {
      return {
        status: 413,
        body: {
          errors: [
            formatGraphQLError(
              new QueryLimitError(
                `Query length ${input.query.length} exceeds the maximum of ${limits.maxQueryLength}.`,
                'QUERY_TOO_LARGE',
              ),
            ),
          ],
        },
      };
    }

    let document: DocumentNode;
    try {
      document = parse(input.query);
    } catch (error) {
      return errorResult(400, [error]);
    }

    const validationErrors = validate(schema, document);
    if (validationErrors.length > 0) {
      return errorResult(400, validationErrors.slice(0, MAX_VALIDATION_ERRORS));
    }

    const operation = getOperationAST(document, input.operationName ?? undefined);
    if (!operation) {
      return errorResult(400, [new GraphQLError('Unable to identify the GraphQL operation.')]);
    }

    try {
      assertWithinLimits(document, limits, input.operationName, schema);
    } catch (error) {
      return errorResult(400, [error]);
    }

    return { document, operation };
  }

  function makeContext(
    input: GraphQLRequestInput,
    dataSourceOverride?: GatewayDataSource,
  ): GatewayContext {
    return createGatewayContext({
      dataSource: dataSourceOverride ?? options.dataSource,
      pubsub,
      user: input.user === undefined ? (options.defaultUser ?? null) : input.user,
      signal: input.signal,
    });
  }

  async function execute(input: GraphQLRequestInput): Promise<GraphQLHttpResult> {
    const prepared = prepare(input);
    if ('status' in prepared) return prepared;
    const { document, operation } = prepared;

    if (!operation || operation.operation !== 'query' && operation.operation !== 'mutation') {
      return errorResult(400, [
        new GraphQLError('Subscriptions must be sent to the streaming endpoint.'),
      ]);
    }

    const isQuery = operation.operation === 'query';
    const context = makeContext(input);
    const cacheKey = isQuery
      ? buildCacheKey(input.query, input.variables, input.operationName, context.user?.id ?? 'anonymous')
      : null;

    if (isQuery && cache && cacheKey) {
      const hit = cache.get(cacheKey);
      if (hit !== undefined) {
        return { status: 200, body: hit as ExecutionResult, cached: true };
      }
    }

    const result = await graphqlExecute({
      schema,
      document,
      contextValue: context,
      variableValues: input.variables ?? undefined,
      operationName: input.operationName ?? undefined,
    });

    // Never cache failed or partial responses.
    if (isQuery && cache && cacheKey && !result.errors) {
      cache.set(cacheKey, result);
    }

    return { status: 200, body: result };
  }

  async function subscribe(
    input: GraphQLRequestInput,
  ): Promise<AsyncIterableIterator<ExecutionResult> | GraphQLHttpResult> {
    const prepared = prepare(input);
    if ('status' in prepared) return prepared;
    const { document, operation } = prepared;

    if (operation?.operation !== 'subscription') {
      return errorResult(400, [new GraphQLError('Expected a subscription operation.')]);
    }

    const context = makeContext(input);
    const result = await graphqlSubscribe({
      schema,
      document,
      contextValue: context,
      variableValues: input.variables ?? undefined,
      operationName: input.operationName ?? undefined,
    });

    if (isAsyncIterable(result)) return result;
    // graphql returns an ExecutionResult when subscription setup fails.
    return { status: 200, body: result };
  }

  return {
    schema,
    limits,
    pubsub,
    cache,
    execute,
    subscribe,
    /** Publishes a crash event to both run-scoped and global subscribers. */
    publishCrashCreated(runId: string, crash: unknown): void {
      pubsub.publish(`crashCreated:${runId}`, crash);
      pubsub.publish('crashCreated:all', crash);
      const event = { type: 'CRASH_CREATED', run: null, crash };
      pubsub.publish(`runEvents:${runId}`, event);
      pubsub.publish('runEvents:all', event);
    },
  };
}

function isAsyncIterable(value: unknown): value is AsyncIterableIterator<ExecutionResult> {
  return Boolean(
    value && typeof value === 'object' && Symbol.asyncIterator in (value as object),
  );
}

export type GraphQLGateway = ReturnType<typeof createGraphQLGateway>;
