/**
 * Shared Zod schemas for the runs endpoints.
 *
 * These schemas are the single source of truth for:
 *   - Request validation inside route handlers (parse via zodParseRequest)
 *   - TypeScript types used by client-side code (z.infer<...>)
 *
 * Issue #1384: establishes the pattern for three exemplar endpoints.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Domain sub-schemas (mirror src/app/types.ts — no runtime import to avoid
// circular deps; TypeScript structural compatibility is enforced by the
// z.infer assignments at the bottom of api-client.ts)
// ---------------------------------------------------------------------------

export const RunStatusSchema = z.enum(['running', 'completed', 'failed', 'cancelled']);
export const RunAreaSchema = z.enum(['auth', 'state', 'budget', 'xdr']);
export const RunSeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);

export const CrashDetailSchema = z.object({
  failureCategory: z.string(),
  signature: z.string(),
  signatureHash: z.number().optional(),
  payload: z.string(),
  replayAction: z.string(),
});

export const RunIssueLinkSchema = z.object({
  label: z.string(),
  href: z.string().url(),
});

export const ArtifactTypeSchema = z.enum(['seed', 'log', 'trace', 'coverage', 'bundle']);

export const ArtifactSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: ArtifactTypeSchema,
  size: z.number(),
  createdAt: z.string().optional(),
  updatedAt: z.string(),
  runId: z.string().optional(),
  content_hash: z.string().optional(),
  contentType: z.enum(['json', 'text', 'hex', 'unknown']).optional(),
}).passthrough();

export const ReplayFingerprintSchema = z.object({
  composite: z.string(),
  components: z.object({
    seedSet: z.string(),
    contractWasmHash: z.string(),
    engineVersion: z.string(),
    networkConfigHash: z.string(),
  }).passthrough(),
  stampedAt: z.string(),
}).passthrough();

export const CorpusStatPointSchema = z.object({
  ts: z.number(),
  corpusSize: z.number(),
  edgesFound: z.number(),
  totalEdges: z.number(),
  execsPerSec: z.number(),
  coveragePct: z.number(),
}).passthrough();

export const RunResourceUsageSchema = z.object({
  cpuInstructions: z.number().optional(),
  memoryBytes: z.number().optional(),
  minBuiltinEntries: z.number().optional(),
}).passthrough();

export const RunFeeSimulationSchema = RunResourceUsageSchema.extend({
  minResourceFee: z.number().optional(),
  inclusionFee: z.number().optional(),
  rentBumps: z.number().optional(),
  feeWarnThreshold: z.number().optional(),
  expensiveSuccess: z.boolean().optional(),
  expensiveFailure: z.boolean().optional(),
}).passthrough();

export const FuzzingRunSchema = z.object({
  id: z.string(),
  parentId: z.string().optional(),
  seedList: z.array(z.number()).optional(),
  campaignId: z.string().optional(),
  fixtureName: z.string().optional(),
  status: RunStatusSchema,
  area: RunAreaSchema,
  severity: RunSeveritySchema,
  duration: z.number(),
  seedCount: z.number(),
  crashDetail: CrashDetailSchema.nullable(),
  // Flat metrics remain for pre-W5-A12 runs; the envelope is additive.
  cpuInstructions: z.number(),
  memoryBytes: z.number(),
  minResourceFee: z.number(),
  resourceUsage: RunResourceUsageSchema.optional(),
  fee: RunFeeSimulationSchema.optional(),
  feeWarnThreshold: z.number().optional(),
  expensiveSuccess: z.boolean().optional(),
  expensiveFailure: z.boolean().optional(),
  queuedAt: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  associatedIssues: z.array(RunIssueLinkSchema).optional(),
  annotations: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  artifacts: z.array(ArtifactSchema).optional(),
  replayFingerprint: ReplayFingerprintSchema.optional(),
  corpusStats: z.array(CorpusStatPointSchema).optional(),
}).passthrough();

// ---------------------------------------------------------------------------
// GET /api/runs — request query params + response
// ---------------------------------------------------------------------------

export const RunsListRequestSchema = z.object({
  status: RunStatusSchema.optional(),
  limit: z
    .string()
    .regex(/^\d+$/, 'limit must be a positive integer')
    .transform(Number)
    .optional(),
  cursor: z.string().optional(),
});

export const RunsListResponseSchema = z.object({
  runs: z.array(FuzzingRunSchema),
  total: z.number(),
  nextCursor: z.string().nullable().optional(),
  hasMore: z.boolean().optional(),
});

export type RunsListRequest = z.infer<typeof RunsListRequestSchema>;
export type RunsListResponse = z.infer<typeof RunsListResponseSchema>;

export const RunSearchHitSchema = z.object({
  run: FuzzingRunSchema,
  score: z.number(),
  matchedFields: z.array(z.object({ field: z.string(), value: z.string() })),
});

export const RunSearchQueryErrorSchema = z.object({
  message: z.string(),
  position: z.number(),
  expected: z.array(z.string()),
});

export const RunSearchResponseSchema = z.object({
  results: z.array(RunSearchHitSchema),
  total: z.number(),
  truncated: z.boolean(),
  hint: z.string().optional(),
  error: RunSearchQueryErrorSchema.optional(),
  indexed: z.number(),
  tookMs: z.number(),
});

export type RunSearchHit = z.infer<typeof RunSearchHitSchema>;
export type RunSearchResponse = z.infer<typeof RunSearchResponseSchema>;

// ---------------------------------------------------------------------------
// GET /api/runs/[id] — response (id comes from path, no body schema needed)
// ---------------------------------------------------------------------------

export const RunDetailResponseSchema = FuzzingRunSchema;

export type RunDetailResponse = z.infer<typeof RunDetailResponseSchema>;

// ---------------------------------------------------------------------------
// Analytics response schemas
// ---------------------------------------------------------------------------

export const CrashEventSchema = z.object({
  signature: z.string(),
  date: z.string(),
  area: RunAreaSchema,
  severity: RunSeveritySchema,
}).passthrough();

export const SignatureFrequencySchema = z.object({
  signature: z.string(),
  totalCount: z.number(),
  area: RunAreaSchema,
  severity: RunSeveritySchema,
}).passthrough();

export const CrashTrendPointSchema = z
  .object({ date: z.string() })
  .catchall(z.union([z.string(), z.number()]));

export const AnalyticsTrendsResponseSchema = z.object({
  trends: z.array(CrashTrendPointSchema),
  signatures: z.array(SignatureFrequencySchema),
}).passthrough();

export const AnalyticsEventsResponseSchema = z.object({
  events: z.array(CrashEventSchema),
}).passthrough();

export type AnalyticsTrendsResponse = z.infer<typeof AnalyticsTrendsResponseSchema>;
export type AnalyticsEventsResponse = z.infer<typeof AnalyticsEventsResponseSchema>;

// ---------------------------------------------------------------------------
// GET /api/webhooks/history — request query params + response
// ---------------------------------------------------------------------------

export const DeliveryStatusFilterSchema = z.enum(['all', 'delivered', 'failed', 'queued', 'parked']);

export const WebhookDeliveryItemSchema = z.object({
  id: z.string(),
  webhookId: z.string(),
  url: z.string(),
  eventType: z.enum([
    'run.started',
    'run.progressing',
    'run.completed',
    'run.failed',
    'run.cancelled',
    'crash.detected',
  ]),
  status: z.enum(['delivered', 'failed', 'queued', 'parked']),
  statusCode: z.number().optional(),
  attempts: z.number(),
  maxAttempts: z.number(),
  createdAt: z.string(),
  lastAttemptedAt: z.string().optional(),
  nextRetryAt: z.string().optional(),
  error: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
  responseBody: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const DeliveryStatsSchema = z.object({
  totalCount: z.number(),
  deliveredCount: z.number(),
  failedCount: z.number(),
  queuedCount: z.number(),
  parkedCount: z.number(),
  successRate: z.number(),
  averageAttempts: z.number(),
});

export const WebhookHistoryRequestSchema = z.object({
  status: DeliveryStatusFilterSchema.default('all'),
  search: z.string().default(''),
});

export const WebhookHistoryResponseSchema = z.object({
  items: z.array(WebhookDeliveryItemSchema),
  stats: DeliveryStatsSchema,
  total: z.number(),
});

export type WebhookHistoryRequest = z.infer<typeof WebhookHistoryRequestSchema>;
export type WebhookHistoryResponse = z.infer<typeof WebhookHistoryResponseSchema>;
export type WebhookDeliveryItem = z.infer<typeof WebhookDeliveryItemSchema>;
export type DeliveryStats = z.infer<typeof DeliveryStatsSchema>;
