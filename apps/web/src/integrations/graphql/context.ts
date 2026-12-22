/**
 * Per-request GraphQL context (#2254).
 *
 * A fresh context (and therefore a fresh DataLoader set) is created for every
 * HTTP request and every subscription event stream. `user` is resolved by the
 * caller from the session/token; the gateway itself trusts `context.user` and
 * mutations require one.
 */

import { createGatewayLoaders, type GatewayLoaders } from './loader';
import type { GatewayDataSource, UserRecord } from './types';
import type { PubSub } from './pubsub';

export interface GatewayContext {
  dataSource: GatewayDataSource;
  loaders: GatewayLoaders;
  user: UserRecord | null;
  pubsub: PubSub;
  requestId: string;
  /** Aborted when the client disconnects; subscriptions should stop on abort. */
  signal?: AbortSignal;
}

export interface CreateContextInput {
  dataSource: GatewayDataSource;
  pubsub: PubSub;
  user?: UserRecord | null;
  requestId?: string;
  signal?: AbortSignal;
}

let requestCounter = 0;

export function createGatewayContext(input: CreateContextInput): GatewayContext {
  requestCounter += 1;
  return {
    dataSource: input.dataSource,
    loaders: createGatewayLoaders(input.dataSource),
    user: input.user ?? null,
    pubsub: input.pubsub,
    requestId: input.requestId ?? `gql-${Date.now().toString(36)}-${requestCounter}`,
    signal: input.signal,
  };
}
