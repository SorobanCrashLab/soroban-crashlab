/**
 * GitHub Checks API reporting for fuzzing campaigns (#2201).
 *
 * A CrashLab run maps to one check run on the PR head SHA so contributors see
 * queued -> in_progress -> completed without leaving GitHub.
 */

export type CrashLabRunStatus =
  | 'queued'
  | 'running'
  | 'passed'
  | 'failed'
  | 'cancelled'
  | 'error';

export type CheckRunStatus = 'queued' | 'in_progress' | 'completed';
export type CheckRunConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'timed_out'
  | 'action_required';

export interface RunStatusMapping {
  status: CheckRunStatus;
  conclusion?: CheckRunConclusion;
}

export function mapRunStatusToCheck(status: CrashLabRunStatus): RunStatusMapping {
  switch (status) {
    case 'queued':
      return { status: 'queued' };
    case 'running':
      return { status: 'in_progress' };
    case 'passed':
      return { status: 'completed', conclusion: 'success' };
    case 'failed':
      return { status: 'completed', conclusion: 'failure' };
    case 'cancelled':
      return { status: 'completed', conclusion: 'cancelled' };
    case 'error':
    default:
      return { status: 'completed', conclusion: 'action_required' };
  }
}

export interface CheckRunPayloadInput {
  name: string;
  headSha: string;
  status: CrashLabRunStatus;
  title?: string;
  summary?: string;
  text?: string;
  detailsUrl?: string;
  externalId?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface CheckRunPayload {
  name: string;
  head_sha: string;
  status: CheckRunStatus;
  conclusion?: CheckRunConclusion;
  details_url?: string;
  external_id?: string;
  started_at?: string;
  completed_at?: string;
  output: { title: string; summary: string; text?: string };
}

export function buildCheckRunPayload(input: CheckRunPayloadInput): CheckRunPayload {
  const mapping = mapRunStatusToCheck(input.status);
  const payload: CheckRunPayload = {
    name: input.name,
    head_sha: input.headSha,
    status: mapping.status,
    output: {
      title: input.title ?? `CrashLab: ${input.status}`,
      summary: input.summary ?? `Fuzzing campaign status: ${input.status}`,
      ...(input.text ? { text: input.text } : {}),
    },
  };
  if (mapping.conclusion) payload.conclusion = mapping.conclusion;
  if (input.detailsUrl) payload.details_url = input.detailsUrl;
  if (input.externalId) payload.external_id = input.externalId;
  if (input.startedAt) payload.started_at = input.startedAt;
  if (input.completedAt) payload.completed_at = input.completedAt;
  return payload;
}

export interface ChecksClientOptions {
  fetchImpl?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
}

export interface CreateCheckRunResult {
  id: number;
  htmlUrl?: string;
}

async function requestJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  init: RequestInit,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl(url, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => undefined);
      const message =
        payload && typeof payload === 'object' && 'message' in payload
          ? String((payload as { message: unknown }).message)
          : `GitHub Checks API failed with status ${response.status}`;
      throw new Error(message);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export function createChecksClient(options: ChecksClientOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = options.apiBase ?? 'https://api.github.com';

  return {
    async createCheckRun(
      token: string,
      owner: string,
      repo: string,
      payload: CheckRunPayload,
    ): Promise<CreateCheckRunResult> {
      const result = await requestJson<{ id: number; html_url?: string }>(
        fetchImpl,
        `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs`,
        token,
        { method: 'POST', body: JSON.stringify(payload) },
      );
      return { id: result.id, htmlUrl: result.html_url };
    },

    async updateCheckRun(
      token: string,
      owner: string,
      repo: string,
      checkRunId: number,
      payload: Omit<CheckRunPayload, 'head_sha'>,
    ): Promise<CreateCheckRunResult> {
      const result = await requestJson<{ id: number; html_url?: string }>(
        fetchImpl,
        `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
          repo,
        )}/check-runs/${checkRunId}`,
        token,
        { method: 'PATCH', body: JSON.stringify(payload) },
      );
      return { id: result.id, htmlUrl: result.html_url };
    },
  };
}
