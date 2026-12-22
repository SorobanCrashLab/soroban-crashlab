/**
 * GraphQL schema and resolvers for the CrashLab gateway (#2254).
 *
 * SDL is kept as a string so it can be served verbatim (tooling/codegen) and
 * built with `buildSchema`; resolvers are attached programmatically. Identity
 * fields go through per-request DataLoaders to avoid N+1 lookups.
 */

import {
  GraphQLError,
  buildSchema,
  isObjectType,
  type GraphQLSchema,
} from 'graphql';
import type { GatewayContext } from './context';
import { clampLimit, DEFAULT_QUERY_LIMITS, type QueryLimits } from './limits';
import type {
  ArtifactRecord,
  CampaignRecord,
  CrashRecord,
  RunRecord,
} from './types';

export const GRAPHQL_SDL = /* GraphQL */ `
  enum RunStatus {
    QUEUED
    RUNNING
    PASSED
    FAILED
    CANCELLED
    ERROR
  }

  enum CrashSeverity {
    CRITICAL
    HIGH
    MEDIUM
    LOW
    INFO
  }

  enum ArtifactKind {
    CORPUS
    CRASH_BUNDLE
    COVERAGE
    OTHER
  }

  enum IntegrationProvider {
    SLACK
    PAGERDUTY
    GITHUB
    JIRA
    LINEAR
    DISCORD
    SENTRY
  }

  type Campaign {
    id: ID!
    name: String!
    target: String
    createdAt: String
    runs(limit: Int = 20): [Run!]!
  }

  type Run {
    id: ID!
    campaignId: ID!
    campaign: Campaign
    status: RunStatus!
    startedAt: String
    finishedAt: String
    crashCount: Int!
    uniqueCrashCount: Int
    coveragePercent: Float
    commitSha: String
    createdAt: String!
    crashes(severity: CrashSeverity, limit: Int = 20, offset: Int = 0): CrashConnection!
    artifacts: [Artifact!]!
  }

  type RunConnection {
    items: [Run!]!
    total: Int!
  }

  type CrashConnection {
    items: [Crash!]!
    total: Int!
  }

  type Crash {
    id: ID!
    runId: ID!
    run: Run
    clusterId: String!
    signature: String!
    crashType: String!
    severity: CrashSeverity!
    occurrences: Int!
    file: String
    line: Int
    resolved: Boolean!
    assigneeId: ID
    assignee: User
  }

  type Artifact {
    id: ID!
    runId: ID!
    run: Run
    name: String!
    kind: ArtifactKind!
    bytes: Int!
    createdAt: String!
  }

  type User {
    id: ID!
    name: String!
    email: String
  }

  type TrendPoint {
    date: String!
    runs: Int!
    crashes: Int!
  }

  type Analytics {
    totalRuns: Int!
    totalCrashes: Int!
    uniqueCrashes: Int!
    passRate: Float!
    averageCoverage: Float
    crashTrend: [TrendPoint!]!
  }

  type Integration {
    id: ID!
    provider: IntegrationProvider!
    enabled: Boolean!
    createdAt: String!
  }

  input CreateCampaignInput {
    name: String!
    target: String
  }

  input StartRunInput {
    campaignId: ID!
    commitSha: String
  }

  enum RunEventType {
    RUN_STARTED
    RUN_COMPLETED
    CRASH_CREATED
  }

  type RunEvent {
    type: RunEventType!
    run: Run
    crash: Crash
  }

  type Query {
    run(id: ID!): Run
    runs(campaignId: ID, status: RunStatus, limit: Int = 20, offset: Int = 0): RunConnection!
    campaign(id: ID!): Campaign
    campaigns(limit: Int = 50): [Campaign!]!
    crash(id: ID!): Crash
    crashes(runId: ID, severity: CrashSeverity, limit: Int = 20, offset: Int = 0): CrashConnection!
    artifact(id: ID!): Artifact
    artifacts(runId: ID): [Artifact!]!
    analytics(campaignId: ID): Analytics!
    integrations(provider: IntegrationProvider): [Integration!]!
    me: User
    user(id: ID!): User
  }

  type Mutation {
    createCampaign(input: CreateCampaignInput!): Campaign!
    startRun(input: StartRunInput!): Run!
    resolveCrash(id: ID!, actor: String): Crash
    assignCrash(id: ID!, assigneeId: ID!): Crash
    setIntegrationEnabled(id: ID!, enabled: Boolean!): Integration
  }

  type Subscription {
    runEvents(runId: ID): RunEvent!
    crashCreated(runId: ID): Crash!
  }
`;

type ResolveFn = (source: any, args: any, context: GatewayContext) => unknown;

function attachResolvers(
  schema: GraphQLSchema,
  typeName: string,
  resolvers: Record<string, ResolveFn>,
): void {
  const type = schema.getType(typeName);
  if (!type || !isObjectType(type)) {
    throw new Error(`Cannot attach resolvers: type ${typeName} is missing or not an object type`);
  }
  const fields = type.getFields();
  for (const [fieldName, resolve] of Object.entries(resolvers)) {
    const field = fields[fieldName];
    if (!field) {
      throw new Error(`Cannot attach resolver: ${typeName}.${fieldName} is not in the schema`);
    }
    if (typeName === 'Subscription') {
      // For subscriptions graphql-js calls `subscribe` to create the event
      // stream, then `resolve` once per event with the payload as source.
      field.subscribe = resolve as typeof field.subscribe;
      field.resolve = ((source: unknown) => source) as typeof field.resolve;
    } else {
      field.resolve = resolve as typeof field.resolve;
    }
  }
}

function offsetValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function requireUser(context: GatewayContext): NonNullable<GatewayContext['user']> {
  if (!context.user) {
    throw new GraphQLError('Authentication required.', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  return context.user;
}

function assertString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GraphQLError(`${field} is required.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new GraphQLError(`${field} must be at most ${maxLength} characters.`, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return trimmed;
}

export interface SchemaOptions {
  limits?: Pick<QueryLimits, 'maxPageSize' | 'defaultPageSize'>;
}

export function createGatewaySchema(options: SchemaOptions = {}): GraphQLSchema {
  const limits = {
    maxPageSize: options.limits?.maxPageSize ?? DEFAULT_QUERY_LIMITS.maxPageSize,
    defaultPageSize: options.limits?.defaultPageSize ?? DEFAULT_QUERY_LIMITS.defaultPageSize,
  };
  const schema = buildSchema(GRAPHQL_SDL);

  attachResolvers(schema, 'Query', {
    run: (_, { id }, ctx) => ctx.loaders.runById.load(id),
    runs: (_, args, ctx) =>
      ctx.dataSource.listRuns({
        campaignId: args.campaignId ?? null,
        status: args.status ?? null,
        limit: clampLimit(args.limit, limits),
        offset: offsetValue(args.offset),
      }),
    campaign: (_, { id }, ctx) => ctx.loaders.campaignById.load(id),
    campaigns: (_, { limit }, ctx) =>
      ctx.dataSource.listCampaigns(clampLimit(limit, limits)),
    crash: (_, { id }, ctx) => ctx.loaders.crashById.load(id),
    crashes: (_, args, ctx) =>
      ctx.dataSource.listCrashes({
        runId: args.runId ?? null,
        severity: args.severity ?? null,
        limit: clampLimit(args.limit, limits),
        offset: offsetValue(args.offset),
      }),
    artifact: (_, { id }, ctx) => ctx.loaders.artifactById.load(id),
    artifacts: (_, { runId }, ctx) => ctx.dataSource.listArtifacts(runId ?? null),
    analytics: (_, { campaignId }, ctx) => ctx.dataSource.getAnalytics(campaignId ?? null),
    integrations: (_, { provider }, ctx) => ctx.dataSource.listIntegrations(provider ?? null),
    me: (_, __, ctx) => (ctx.user ? ctx.loaders.userById.load(ctx.user.id) : null),
    user: (_, { id }, ctx) => ctx.loaders.userById.load(id),
  });

  attachResolvers(schema, 'Mutation', {
    createCampaign: (_, { input }, ctx) => {
      requireUser(ctx);
      return ctx.dataSource.createCampaign({
        name: assertString(input?.name, 'name', 128),
        target: input?.target != null ? assertString(input.target, 'target', 512) : null,
      });
    },
    startRun: async (_, { input }, ctx) => {
      requireUser(ctx);
      const campaignId = assertString(input?.campaignId, 'campaignId', 128);
      const run = await ctx.dataSource.startRun({
        campaignId,
        commitSha: input?.commitSha != null ? assertString(input.commitSha, 'commitSha', 64) : null,
      });
      ctx.pubsub.publish('runEvents:all', { type: 'RUN_STARTED', run, crash: null });
      ctx.pubsub.publish(`runEvents:${run.id}`, { type: 'RUN_STARTED', run, crash: null });
      return run;
    },
    resolveCrash: async (_, { id, actor }, ctx) => {
      const user = requireUser(ctx);
      const crash = await ctx.dataSource.resolveCrash(id, actor ?? user.name);
      if (crash) {
        ctx.loaders.crashById.clear(id);
        ctx.pubsub.publish('runEvents:all', { type: 'RUN_COMPLETED', run: null, crash });
      }
      return crash;
    },
    assignCrash: async (_, { id, assigneeId }, ctx) => {
      requireUser(ctx);
      const assignee = await ctx.loaders.userById.load(assigneeId);
      if (!assignee) {
        throw new GraphQLError('Assignee not found.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      const crash = await ctx.dataSource.assignCrash(id, assigneeId);
      if (crash) ctx.loaders.crashById.clear(id);
      return crash;
    },
    setIntegrationEnabled: (_, { id, enabled }, ctx) => {
      requireUser(ctx);
      return ctx.dataSource.setIntegrationEnabled(id, Boolean(enabled));
    },
  });

  attachResolvers(schema, 'Campaign', {
    runs: async (campaign: CampaignRecord, { limit }, ctx) => {
      const page = await ctx.dataSource.listRuns({
        campaignId: campaign.id,
        limit: clampLimit(limit, limits),
        offset: 0,
      });
      return page.items;
    },
  });

  attachResolvers(schema, 'Run', {
    campaign: (run: RunRecord, _, ctx) => ctx.loaders.campaignById.load(run.campaignId),
    crashes: (run: RunRecord, args, ctx) =>
      ctx.dataSource.listCrashes({
        runId: run.id,
        severity: args.severity ?? null,
        limit: clampLimit(args.limit, limits),
        offset: offsetValue(args.offset),
      }),
    artifacts: (run: RunRecord, _, ctx) => ctx.dataSource.listArtifacts(run.id),
  });

  attachResolvers(schema, 'Crash', {
    run: (crash: CrashRecord, _, ctx) => ctx.loaders.runById.load(crash.runId),
    assignee: (crash: CrashRecord, _, ctx) =>
      crash.assigneeId ? ctx.loaders.userById.load(crash.assigneeId) : null,
  });

  attachResolvers(schema, 'Artifact', {
    run: (artifact: ArtifactRecord, _, ctx) => ctx.loaders.runById.load(artifact.runId),
  });

  attachResolvers(schema, 'Subscription', {
    runEvents: (_, { runId }, ctx) =>
      ctx.pubsub.subscribe(runId ? `runEvents:${runId}` : 'runEvents:all'),
    crashCreated: (_, { runId }, ctx) =>
      ctx.pubsub.subscribe(runId ? `crashCreated:${runId}` : 'crashCreated:all'),
  });

  return schema;
}
