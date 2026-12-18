/**
 * Slack slash commands for CrashLab (#2202).
 *
 * Slack POSTs `application/x-www-form-urlencoded` bodies to the command's
 * Request URL. Parsing is split from execution so the command grammar is
 * unit-testable without Slack: `parseSlashCommandForm` validates the envelope,
 * `parseCrashLabCommand` parses `/crashlab <subcommand> ...`.
 */

export const CRASHLAB_SLASH_COMMAND = '/crashlab';
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type CrashLabCommand =
  | { name: 'help' }
  | { name: 'runs' }
  | { name: 'status'; runId: string }
  | { name: 'crash'; runId: string; clusterId?: string }
  | { name: 'assign'; runId: string; clusterId: string; assignee: string }
  | { name: 'resolve'; runId: string; clusterId: string };

export type CommandParseResult =
  | { ok: true; command: CrashLabCommand }
  | { ok: false; error: string; usage: string };

export interface SlashCommandEnvelope {
  command: string;
  text: string;
  userId: string;
  userName?: string;
  channelId: string;
  teamId: string;
  responseUrl?: string;
  triggerId?: string;
}

export const COMMAND_USAGE =
  'Usage: `/crashlab status <run>` · `/crashlab crash <run> [cluster]` · ' +
  '`/crashlab assign <run> <cluster> @user` · `/crashlab resolve <run> <cluster>` · ' +
  '`/crashlab runs` · `/crashlab help`';

function isId(value: string | undefined): value is string {
  return Boolean(value && ID_PATTERN.test(value));
}

/**
 * Splits on whitespace, tolerating Slack's occasional smart quotes and extra
 * spaces. Returns tokens with wrapping quotes removed.
 */
export function tokenizeCommandText(text: string): string[] {
  return text
    .replace(/[“”]/g, '"')
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^["']|["']$/g, ''))
    .filter((token) => token.length > 0);
}

export function parseCrashLabCommand(rawText: string): CommandParseResult {
  const tokens = tokenizeCommandText(rawText ?? '');
  if (tokens.length === 0) return { ok: true, command: { name: 'help' } };

  const [subcommand, ...args] = tokens;

  switch (subcommand.toLowerCase()) {
    case 'help':
      return { ok: true, command: { name: 'help' } };
    case 'runs':
      return { ok: true, command: { name: 'runs' } };
    case 'status': {
      if (args.length > 1) return { ok: false, error: '`status` takes a single run id.', usage: COMMAND_USAGE };
      if (!isId(args[0])) return { ok: false, error: '`status` needs a run id.', usage: COMMAND_USAGE };
      return { ok: true, command: { name: 'status', runId: args[0] } };
    }
    case 'crash': {
      if (args.length > 2) return { ok: false, error: '`crash` takes a run id and optional cluster id.', usage: COMMAND_USAGE };
      if (!isId(args[0])) return { ok: false, error: '`crash` needs a run id.', usage: COMMAND_USAGE };
      if (args[1] !== undefined && !isId(args[1])) {
        return { ok: false, error: 'Cluster id contains unsupported characters.', usage: COMMAND_USAGE };
      }
      return args[1]
        ? { ok: true, command: { name: 'crash', runId: args[0], clusterId: args[1] } }
        : { ok: true, command: { name: 'crash', runId: args[0] } };
    }
    case 'assign': {
      if (args.length > 3) return { ok: false, error: '`assign` takes a run id, cluster id and one handle.', usage: COMMAND_USAGE };
      if (!isId(args[0]) || !isId(args[1])) {
        return { ok: false, error: '`assign` needs a run id and a cluster id.', usage: COMMAND_USAGE };
      }
      const assignee = args[2]?.replace(/^@/, '');
      if (!assignee || !/^[A-Za-z0-9_.-]{1,64}$/.test(assignee)) {
        return { ok: false, error: '`assign` needs a Slack handle, e.g. `@alice`.', usage: COMMAND_USAGE };
      }
      return { ok: true, command: { name: 'assign', runId: args[0], clusterId: args[1], assignee } };
    }
    case 'resolve': {
      if (args.length > 2) return { ok: false, error: '`resolve` takes a run id and a cluster id.', usage: COMMAND_USAGE };
      if (!isId(args[0]) || !isId(args[1])) {
        return { ok: false, error: '`resolve` needs a run id and a cluster id.', usage: COMMAND_USAGE };
      }
      return { ok: true, command: { name: 'resolve', runId: args[0], clusterId: args[1] } };
    }
    default:
      return { ok: false, error: `Unknown subcommand \`${subcommand}\`.`, usage: COMMAND_USAGE };
  }
}

export type EnvelopeParseResult =
  | { ok: true; envelope: SlashCommandEnvelope }
  | { ok: false; error: string };

export function parseSlashCommandForm(form: URLSearchParams): EnvelopeParseResult {
  const command = form.get('command')?.trim() ?? '';
  if (command !== CRASHLAB_SLASH_COMMAND) {
    return { ok: false, error: `Unexpected command \`${command || 'missing'}\`.` };
  }

  const userId = form.get('user_id')?.trim();
  const channelId = form.get('channel_id')?.trim();
  if (!userId || !channelId) {
    return { ok: false, error: 'Slack payload is missing user_id or channel_id.' };
  }

  return {
    ok: true,
    envelope: {
      command,
      text: form.get('text') ?? '',
      userId,
      userName: form.get('user_name') ?? undefined,
      channelId,
      teamId: form.get('team_id') ?? '',
      responseUrl: form.get('response_url') ?? undefined,
      triggerId: form.get('trigger_id') ?? undefined,
    },
  };
}
