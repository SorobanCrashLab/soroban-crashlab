/**
 * Block Kit payloads for `/crashlab` responses (#2202).
 *
 * Every command answers ephemerally (only the invoker sees it), which keeps
 * channel noise down while still giving a deep link into the dashboard.
 */

export type SlackBlock = Record<string, unknown>;

export interface SlackCommandResponse {
  response_type: 'ephemeral' | 'in_channel';
  text: string;
  blocks: SlackBlock[];
}

export interface RunSummary {
  runId: string;
  campaign: string;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'cancelled' | 'error';
  crashCount: number;
  uniqueCrashCount?: number;
  coveragePercent?: number;
  startedAt?: string;
  finishedAt?: string;
  dashboardUrl?: string;
}

export interface CrashSummary {
  clusterId: string;
  signature: string;
  crashType: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  occurrences: number;
  assignee?: string;
  resolved?: boolean;
  file?: string;
  line?: number;
}

const STATUS_EMOJI: Record<RunSummary['status'], string> = {
  queued: ':hourglass:',
  running: ':runner:',
  passed: ':white_check_mark:',
  failed: ':x:',
  cancelled: ':no_entry_sign:',
  error: ':warning:',
};

const SEVERITY_EMOJI: Record<CrashSummary['severity'], string> = {
  critical: ':rotating_light:',
  high: ':fire:',
  medium: ':large_orange_diamond:',
  low: ':small_blue_diamond:',
  info: ':information_source:',
};

function section(text: string): SlackBlock {
  return { type: 'section', text: { type: 'mrkdwn', text } };
}

function context(text: string): SlackBlock {
  return { type: 'context', elements: [{ type: 'mrkdwn', text }] };
}

function header(text: string): SlackBlock {
  return { type: 'header', text: { type: 'plain_text', text, emoji: true } };
}

function linkButton(text: string, url: string): SlackBlock {
  return {
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: { type: 'plain_text', text },
        url,
        action_id: 'crashlab_open_dashboard',
      },
    ],
  };
}

export function buildHelpResponse(): SlackCommandResponse {
  const text = 'CrashLab slash commands';
  return {
    response_type: 'ephemeral',
    text,
    blocks: [
      header(text),
      section(
        '*Runs*\n' +
          '• `/crashlab runs` — recent fuzzing runs\n' +
          '• `/crashlab status <run>` — status, crash count and coverage\n' +
          '• `/crashlab crash <run> [cluster]` — crash clusters for a run',
      ),
      section(
        '*Triage*\n' +
          '• `/crashlab assign <run> <cluster> @user` — assign a crash\n' +
          '• `/crashlab resolve <run> <cluster>` — mark a crash resolved',
      ),
      context('CrashLab keeps Slack and PagerDuty incident state in sync.'),
    ],
  };
}

export function buildRunStatusResponse(run: RunSummary): SlackCommandResponse {
  const coverage =
    run.coveragePercent !== undefined ? ` · ${run.coveragePercent.toFixed(1)}% coverage` : '';
  const unique =
    run.uniqueCrashCount !== undefined ? ` (${run.uniqueCrashCount} unique)` : '';
  const blocks: SlackBlock[] = [
    header(`Run ${run.runId}`),
    section(
      `${STATUS_EMOJI[run.status]} *${run.status}* · campaign \`${run.campaign}\`\n` +
        `:bug: *${run.crashCount}* crash${run.crashCount === 1 ? '' : 'es'}${unique}${coverage}`,
    ),
    context(
      [
        run.startedAt ? `Started ${run.startedAt}` : undefined,
        run.finishedAt ? `Finished ${run.finishedAt}` : undefined,
      ]
        .filter(Boolean)
        .join(' · ') || 'No timing information yet',
    ),
  ];
  if (run.dashboardUrl) blocks.push(linkButton('Open run', run.dashboardUrl));

  return {
    response_type: 'ephemeral',
    text: `Run ${run.runId}: ${run.status}, ${run.crashCount} crashes`,
    blocks,
  };
}

export function buildCrashListResponse(
  runId: string,
  crashes: readonly CrashSummary[],
  dashboardUrl?: string,
): SlackCommandResponse {
  if (crashes.length === 0) {
    return {
      response_type: 'ephemeral',
      text: `No crashes recorded for run ${runId}.`,
      blocks: [header(`Run ${runId}`), section(':white_check_mark: No crashes recorded.')],
    };
  }

  const lines = crashes.slice(0, 10).map((crash) => {
    const location = crash.file ? ` — \`${crash.file}${crash.line ? `:${crash.line}` : ''}\`` : '';
    const state = crash.resolved
      ? ':white_check_mark: resolved'
      : crash.assignee
        ? `:bust_in_silhouette: ${crash.assignee}`
        : ':inbox_tray: unassigned';
    return (
      `${SEVERITY_EMOJI[crash.severity]} *${crash.clusterId}* · \`${crash.crashType}\` · ` +
      `${crash.occurrences}× · ${state}${location}\n_${crash.signature.slice(0, 160)}_`
    );
  });

  const blocks: SlackBlock[] = [
    header(`Run ${runId} · ${crashes.length} crash cluster${crashes.length === 1 ? '' : 's'}`),
    section(lines.join('\n\n')),
  ];
  if (crashes.length > 10) {
    blocks.push(context(`Showing the top 10 of ${crashes.length}. Open the dashboard for all.`));
  }
  if (dashboardUrl) blocks.push(linkButton('Open crashes', dashboardUrl));

  return {
    response_type: 'ephemeral',
    text: `${crashes.length} crash clusters in run ${runId}`,
    blocks,
  };
}

export function buildAssignmentResponse(input: {
  runId: string;
  clusterId: string;
  assignee: string;
  actor: string;
  alreadyAssignedTo?: string;
}): SlackCommandResponse {
  const changed = input.alreadyAssignedTo !== input.assignee;
  const text = changed
    ? `Assigned ${input.clusterId} to @${input.assignee}`
    : `${input.clusterId} is already assigned to @${input.assignee}`;
  return {
    response_type: 'ephemeral',
    text,
    blocks: [
      section(
        `${changed ? ':bust_in_silhouette:' : ':heavy_check_mark:'} *${input.clusterId}* in run ` +
          `\`${input.runId}\` ${changed ? 'assigned to' : 'is already assigned to'} *@${input.assignee}*\n` +
          `_by ${input.actor}_`,
      ),
    ],
  };
}

export function buildResolvedResponse(input: {
  runId: string;
  clusterId: string;
  actor: string;
  alreadyResolved?: boolean;
}): SlackCommandResponse {
  return {
    response_type: 'ephemeral',
    text: input.alreadyResolved
      ? `${input.clusterId} was already resolved`
      : `Resolved ${input.clusterId}`,
    blocks: [
      section(
        `${input.alreadyResolved ? ':heavy_check_mark:' : ':white_check_mark:'} *${input.clusterId}* ` +
          `in run \`${input.runId}\` ${input.alreadyResolved ? 'was already' : 'is now'} *resolved*` +
          `\n_by ${input.actor}_`,
      ),
    ],
  };
}

export function buildErrorResponse(message: string, usage?: string): SlackCommandResponse {
  const blocks: SlackBlock[] = [section(`:warning: ${message}`)];
  if (usage) blocks.push(context(usage));
  return { response_type: 'ephemeral', text: message, blocks };
}
