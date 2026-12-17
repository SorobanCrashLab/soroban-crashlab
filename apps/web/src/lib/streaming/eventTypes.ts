/**
 * Zod schemas and TypeScript types for run stream events (#2191).
 *
 * Extends the existing per-run stream types to cover global (dashboard-level)
 * events: run.created, run.status_changed, run.metrics_updated, run.crashed,
 * run.completed, artifact.uploaded.
 *
 * HRD-096 additions:
 * - connection.shed: Server-initiated connection termination with recovery guidance
 * - connection.recovery: Connection metadata for resume support
 */

import { z } from 'zod';
import type { FuzzingRun, RunStatus } from '@/app/types';

export type RunCreatedEvent = {
  type: 'run.created';
  run: FuzzingRun;
};

export type RunStatusChangedEvent = {
  type: 'run.status_changed';
  runId: string;
  oldStatus: RunStatus;
  newStatus: RunStatus;
  metrics?: { seedCount: number; duration: number };
};

export type RunMetricsUpdatedEvent = {
  type: 'run.metrics_updated';
  runId: string;
  metrics: { seedCount: number; duration: number };
};

export type RunCrashedEvent = {
  type: 'run.crashed';
  runId: string;
  crashDetail: unknown;
};

export type RunCompletedEvent = {
  type: 'run.completed';
  runId: string;
  metrics: { seedCount: number; duration: number };
};

export type ArtifactUploadedEvent = {
  type: 'artifact.uploaded';
  runId: string;
  artifact: unknown;
};

export type HeartbeatEvent = {
  type: 'heartbeat';
  at: string;
};

/** Connection shed event for graceful termination (#HRD-096). */
export type ConnectionShedEvent = {
  type: 'connection.shed';
  reason: 'limit_exceeded' | 'reconnect_suggested' | 'server_recycling' | 'stale';
  message: string;
  reconnectAfterMs?: number;
};

/** Connection recovery event with metadata (#HRD-096). */
export type ConnectionRecoveryEvent = {
  type: 'connection.recovery';
  /** Server-assigned connection identifier. */
  connectionId: string;
  /** Last event sequence number before this connection. */
  lastSeq: number;
};

export type AllEventTypes =
  | RunCreatedEvent
  | RunStatusChangedEvent
  | RunMetricsUpdatedEvent
  | RunCrashedEvent
  | RunCompletedEvent
  | ArtifactUploadedEvent
  | HeartbeatEvent
  | ConnectionShedEvent
  | ConnectionRecoveryEvent;

export type StreamEventType = AllEventTypes['type'];

export interface StreamEnvelope<T extends AllEventTypes = AllEventTypes> {
  seq: number;
  event: T;
}

export const EVENT_TYPES: StreamEventType[] = [
  'run.created',
  'run.status_changed',
  'run.metrics_updated',
  'run.crashed',
  'run.completed',
  'artifact.uploaded',
  'heartbeat',
  // HRD-096 additions
  'connection.shed',
  'connection.recovery',
];

// Zod schemas for validation
export const RunStatusChangedSchema = z.object({
  type: z.literal('run.status_changed'),
  runId: z.string(),
  oldStatus: z.string(),
  newStatus: z.string(),
  metrics: z.object({ seedCount: z.number(), duration: z.number() }).optional(),
});

export const RunMetricsUpdatedSchema = z.object({
  type: z.literal('run.metrics_updated'),
  runId: z.string(),
  metrics: z.object({ seedCount: z.number(), duration: z.number() }),
});

export const RunCrashedSchema = z.object({
  type: z.literal('run.crashed'),
  runId: z.string(),
  crashDetail: z.unknown(),
});

export const RunCompletedSchema = z.object({
  type: z.literal('run.completed'),
  runId: z.string(),
  metrics: z.object({ seedCount: z.number(), duration: z.number() }),
});

export const ArtifactUploadedSchema = z.object({
  type: z.literal('artifact.uploaded'),
  runId: z.string(),
  artifact: z.unknown(),
});

export const StreamEnvelopeSchema = z.object({
  seq: z.number(),
  event: z.object({
    type: z.string(),
  }).passthrough(),
});
