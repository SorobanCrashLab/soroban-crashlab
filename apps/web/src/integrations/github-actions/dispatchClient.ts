/**
 * GitHub Actions `workflow_dispatch` client (#2201).
 *
 * Uses the REST endpoint:
 *   POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches
 * which returns 204 No Content on success. The transport is injectable so
 * tests never touch api.github.com.
 */

import { parseRepository, type DispatchWorkflowRequest } from './inputs';

export interface DispatchClientOptions {
  fetchImpl?: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
}

export interface DispatchResult {
  dispatched: true;
  owner: string;
  repo: string;
  workflowId: string;
  ref: string;
}

export interface GithubApiError {
  message: string;
  status: number;
}

export class GithubDispatchError extends Error {
  readonly status: number;
  constructor(error: GithubApiError) {
    super(error.message);
    this.name = 'GithubDispatchError';
    this.status = error.status;
  }
}

async function readGithubError(response: Response): Promise<string> {
  const payload: unknown = await response.json().catch(() => undefined);
  if (
    payload &&
    typeof payload === 'object' &&
    'message' in payload &&
    typeof (payload as { message?: unknown }).message === 'string'
  ) {
    return (payload as { message: string }).message;
  }
  return `GitHub API request failed with status ${response.status}`;
}

export function createWorkflowDispatchClient(options: DispatchClientOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = options.apiBase ?? 'https://api.github.com';

  return {
    async dispatch(
      token: string,
      request: DispatchWorkflowRequest,
    ): Promise<DispatchResult> {
      const repository = parseRepository(request.repository);
      if (!repository) {
        throw new GithubDispatchError({
          message: 'repository must be in the form owner/repository',
          status: 400,
        });
      }
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        options.timeoutMs ?? 10_000,
      );
      try {
        const response = await fetchImpl(
          `${apiBase}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(
            repository.repo,
          )}/actions/workflows/${encodeURIComponent(request.workflowId)}/dispatches`,
          {
            method: 'POST',
            headers: {
              Accept: 'application/vnd.github+json',
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              'X-GitHub-Api-Version': '2022-11-28',
            },
            body: JSON.stringify({
              ref: request.ref,
              inputs: {
                ...request.inputs,
                campaign: request.campaign,
                ...(request.target ? { target: request.target } : {}),
              },
            }),
            signal: controller.signal,
          },
        );

        if (response.status !== 204 && !response.ok) {
          throw new GithubDispatchError({
            message: await readGithubError(response),
            status: response.status,
          });
        }

        return {
          dispatched: true,
          owner: repository.owner,
          repo: repository.repo,
          workflowId: request.workflowId,
          ref: request.ref,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
