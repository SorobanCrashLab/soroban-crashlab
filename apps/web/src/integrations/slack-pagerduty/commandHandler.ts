/**
 * Executes parsed `/crashlab` commands against a data source (#2202).
 *
 * The data source is an interface so the route can back it with the real run
 * store, while tests use `createInMemoryCommandDataSource`. Commands that
 * mutate triage state are idempotent: re-running `assign` or `resolve` reports
 * the existing state instead of failing or rewriting history.
 */

import {
  COMMAND_USAGE,
  parseCrashLabCommand,
  type CrashLabCommand,
  type SlashCommandEnvelope,
} from './slashCommands';
import {
  buildAssignmentResponse,
  buildCrashListResponse,
  buildErrorResponse,
  buildHelpResponse,
  buildResolvedResponse,
  buildRunStatusResponse,
  type CrashSummary,
  type RunSummary,
  type SlackCommandResponse,
} from './slackBlocks';

export interface CrashTriageState {
  assignee?: string;
  resolved?: boolean;
  resolvedBy?: string;
  resolvedAt?: string;
}

export interface SlashCommandDataSource {
  listRuns(limit: number): Promise<RunSummary[]> | RunSummary[];
  getRun(runId: string): Promise<RunSummary | undefined> | RunSummary | undefined;
  listCrashes(runId: string): Promise<CrashSummary[]> | CrashSummary[];
  getTriage(runId: string, clusterId: string): Promise<CrashTriageState | undefined> | CrashTriageState | undefined;
  assign(
    runId: string,
    clusterId: string,
    assignee: string,
    actor: string,
  ): Promise<CrashTriageState | undefined> | CrashTriageState | undefined;
  resolve(
    runId: string,
    clusterId: string,
    actor: string,
  ): Promise<CrashTriageState | undefined> | CrashTriageState | undefined;
}

export interface CommandDataSourceSeed {
  runs?: RunSummary[];
  crashes?: Record<string, CrashSummary[]>;
  triage?: Record<string, CrashTriageState>;
}

function triageKey(runId: string, clusterId: string): string {
  return `${runId}::${clusterId}`;
}

/** In-memory implementation used by tests and single-process deployments. */
export function createInMemoryCommandDataSource(seed: CommandDataSourceSeed = {}): SlashCommandDataSource {
  const runs = new Map((seed.runs ?? []).map((run) => [run.runId, { ...run }]));
  const crashes = new Map(
    Object.entries(seed.crashes ?? {}).map(([runId, list]) => [runId, list.map((c) => ({ ...c }))]),
  );
  const triage = new Map(Object.entries(seed.triage ?? {}).map(([key, value]) => [key, { ...value }]));

  const handle = (runId: string, clusterId: string) => {
    const existing = triage.get(triageKey(runId, clusterId));
    const crash = crashes.get(runId)?.find((c) => c.clusterId === clusterId);
    if (!existing && !crash) return undefined;
    return existing ?? {};
  };

  return {
    listRuns(limit) {
      return Array.from(runs.values()).slice(0, limit);
    },
    getRun(runId) {
      return runs.get(runId);
    },
    listCrashes(runId) {
      const list = crashes.get(runId) ?? [];
      return list.map((crash) => {
        const state = triage.get(triageKey(runId, crash.clusterId));
        return { ...crash, ...(state ?? {}) };
      });
    },
    getTriage(runId, clusterId) {
      return handle(runId, clusterId);
    },
    assign(runId, clusterId, assignee) {
      const current = handle(runId, clusterId);
      if (!current) return undefined;
      const next = { ...current, assignee };
      triage.set(triageKey(runId, clusterId), next);
      return next;
    },
    resolve(runId, clusterId, actor) {
      const current = handle(runId, clusterId);
      if (!current) return undefined;
      if (current.resolved) return current;
      const next = {
        ...current,
        resolved: true,
        resolvedBy: actor,
        resolvedAt: new Date().toISOString(),
      };
      triage.set(triageKey(runId, clusterId), next);
      return next;
    },
  };
}

export interface HandleCommandOptions {
  /** Injected so tests can freeze time; defaults to `new Date()`. */
  now?: () => Date;
  maxRuns?: number;
}

export async function handleCrashLabCommand(
  envelope: SlashCommandEnvelope,
  parsed: CrashLabCommand,
  dataSource: SlashCommandDataSource,
  options: HandleCommandOptions = {},
): Promise<SlackCommandResponse> {
  const actor = envelope.userName ? `@${envelope.userName}` : `<@${envelope.userId}>`;

  switch (parsed.name) {
    case 'help':
      return buildHelpResponse();

    case 'runs': {
      const runs = await dataSource.listRuns(options.maxRuns ?? 10);
      if (runs.length === 0) {
        return buildErrorResponse('No fuzzing runs yet.', COMMAND_USAGE);
      }
      const lines = runs.map(
        (run) =>
          `${run.status === 'passed' ? ':white_check_mark:' : run.status === 'failed' ? ':x:' : ':hourglass:'} ` +
          `\`${run.runId}\` · ${run.campaign} · *${run.status}* · ${run.crashCount} crashes`,
      );
      return {
        response_type: 'ephemeral',
        text: `${runs.length} recent runs`,
        blocks: [
          { type: 'header', text: { type: 'plain_text', text: 'Recent fuzzing runs', emoji: true } },
          { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
          {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: 'Use `/crashlab status <run>` for details.' }],
          },
        ],
      };
    }

    case 'status': {
      const run = await dataSource.getRun(parsed.runId);
      if (!run) return buildErrorResponse(`Run \`${parsed.runId}\` was not found.`);
      return buildRunStatusResponse(run);
    }

    case 'crash': {
      const run = await dataSource.getRun(parsed.runId);
      if (!run) return buildErrorResponse(`Run \`${parsed.runId}\` was not found.`);
      const crashes = await dataSource.listCrashes(parsed.runId);
      const filtered = parsed.clusterId
        ? crashes.filter((crash) => crash.clusterId === parsed.clusterId)
        : crashes;
      if (parsed.clusterId && filtered.length === 0) {
        return buildErrorResponse(`Cluster \`${parsed.clusterId}\` was not found in run \`${parsed.runId}\`.`);
      }
      return buildCrashListResponse(parsed.runId, filtered, run.dashboardUrl);
    }

    case 'assign': {
      const current = await dataSource.getTriage(parsed.runId, parsed.clusterId);
      if (!current) {
        return buildErrorResponse(
          `Cluster \`${parsed.clusterId}\` was not found in run \`${parsed.runId}\`.`,
        );
      }
      await dataSource.assign(parsed.runId, parsed.clusterId, parsed.assignee, actor);
      return buildAssignmentResponse({
        runId: parsed.runId,
        clusterId: parsed.clusterId,
        assignee: parsed.assignee,
        actor,
        alreadyAssignedTo: current.assignee,
      });
    }

    case 'resolve': {
      const current = await dataSource.getTriage(parsed.runId, parsed.clusterId);
      if (!current) {
        return buildErrorResponse(
          `Cluster \`${parsed.clusterId}\` was not found in run \`${parsed.runId}\`.`,
        );
      }
      const alreadyResolved = current.resolved === true;
      await dataSource.resolve(parsed.runId, parsed.clusterId, actor);
      return buildResolvedResponse({
        runId: parsed.runId,
        clusterId: parsed.clusterId,
        actor,
        alreadyResolved,
      });
    }

    default:
      return buildErrorResponse('Unsupported command.', COMMAND_USAGE);
  }
}

/** Convenience entry point for the route: parse text, then execute. */
export async function runSlashCommand(
  envelope: SlashCommandEnvelope,
  dataSource: SlashCommandDataSource,
  options: HandleCommandOptions = {},
): Promise<SlackCommandResponse> {
  const parsed = parseCrashLabCommand(envelope.text);
  if (!parsed.ok) return buildErrorResponse(parsed.error, parsed.usage);
  return handleCrashLabCommand(envelope, parsed.command, dataSource, options);
}
