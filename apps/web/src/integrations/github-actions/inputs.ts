/**
 * Validated inputs for the native GitHub Actions integration (#2201).
 *
 * There are two surfaces:
 *  - the CrashLab API (`dispatchWorkflowSchema`) used by the dashboard/API route
 *  - the composite/node Action (`normalizeActionInputs`) which receives
 *    string-keyed `INPUT_*` environment variables from the runner
 */

import { z } from 'zod';

export const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseRepository(repository: string | null | undefined): {
  owner: string;
  repo: string;
} | null {
  if (!repository || !repositoryPattern.test(repository)) return null;
  const [owner, repo] = repository.split('/');
  return owner && repo ? { owner, repo } : null;
}

export const dispatchWorkflowSchema = z.object({
  repository: z.string().regex(repositoryPattern, 'repository must be owner/repository'),
  workflowId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_.\-/]+$/, 'workflowId must be a workflow file or numeric id')
    .default('fuzz.yml'),
  ref: z.string().min(1).max(255).default('main'),
  campaign: z.string().min(1).max(128),
  target: z.string().min(1).max(512).optional(),
  inputs: z.record(z.string(), z.string()).default({}),
});

export type DispatchWorkflowRequest = z.infer<typeof dispatchWorkflowSchema>;

export const artifactKindSchema = z.enum(['corpus', 'crash-bundle', 'coverage', 'other']);
export type ArtifactKind = z.infer<typeof artifactKindSchema>;

export interface GithubActionInputs {
  campaign: string;
  target?: string;
  artifact?: string;
  apiToken: string;
  crashlabUrl: string;
}

export interface ActionInputErrors {
  campaign?: string;
  apiToken?: string;
  crashlabUrl?: string;
}

export function normalizeActionInputs(
  env: Record<string, string | undefined>,
): { ok: true; inputs: GithubActionInputs } | { ok: false; errors: ActionInputErrors } {
  const get = (name: string) =>
    env[`INPUT_${name.replace(/[\s-]+/g, '_').toUpperCase()}`]?.trim();
  const errors: ActionInputErrors = {};

  const campaign = get('campaign') ?? '';
  if (!campaign) errors.campaign = 'campaign is required';

  const apiToken = get('api-token') ?? '';
  if (!apiToken) errors.apiToken = 'api-token is required';

  const crashlabUrl = (get('crashlab-url') ?? 'https://crashlab.dev').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(crashlabUrl)) {
    errors.crashlabUrl = 'crashlab-url must be an absolute http(s) URL';
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    inputs: {
      campaign,
      target: get('target') || undefined,
      artifact: get('artifact') || undefined,
      apiToken,
      crashlabUrl,
    },
  };
}

export interface ActionOutputs {
  run_id: string;
  dashboard_url: string;
  crash_count: string;
}

export function toActionOutputs(result: {
  runId: string;
  dashboardUrl: string;
  crashCount: number;
}): ActionOutputs {
  return {
    run_id: result.runId,
    dashboard_url: result.dashboardUrl,
    crash_count: String(result.crashCount),
  };
}

/** Appends outputs in the multi-line `GITHUB_OUTPUT` file format. */
export function serializeActionOutputs(outputs: Record<string, string>): string {
  return Object.entries(outputs)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
}
