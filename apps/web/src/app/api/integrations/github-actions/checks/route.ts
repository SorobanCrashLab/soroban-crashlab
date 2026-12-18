/**
 * POST /api/integrations/github-actions/checks (#2201)
 *
 * Creates or updates a GitHub check run for a fuzzing campaign so PR authors
 * see queued -> running -> completed without leaving GitHub.
 */

import { z } from 'zod';
import { successResponse } from '@/lib/api-response-utils';
import { createRouteHandler, jsonError } from '@/lib/route-handler';
import { buildCheckRunPayload, createChecksClient } from '@/integrations/github-actions/checkReporter';
import { parseRepository, repositoryPattern } from '@/integrations/github-actions/inputs';

const checksSchema = z.object({
  repository: z.string().regex(repositoryPattern),
  headSha: z.string().min(7).max(64),
  campaign: z.string().min(1).max(128),
  status: z.enum(['queued', 'running', 'passed', 'failed', 'cancelled', 'error']),
  checkRunId: z.number().int().positive().optional(),
  title: z.string().max(255).optional(),
  summary: z.string().max(65_535).optional(),
  text: z.string().max(65_535).optional(),
  detailsUrl: z.string().url().optional(),
  externalId: z.string().max(255).optional(),
});

function getGithubToken(): string | null {
  return process.env.GITHUB_ACTIONS_TOKEN ?? process.env.GITHUB_TOKEN ?? null;
}

export const POST = createRouteHandler(
  {
    label: 'POST /api/integrations/github-actions/checks',
    fallbackMessage: 'Unable to report the run to GitHub Checks.',
    bodySchema: checksSchema,
  },
  async (_request, { body }) => {
    const token = getGithubToken();
    const repository = parseRepository(body.repository);
    if (!token) {
      return jsonError(
        'GitHub Actions is not configured. Set GITHUB_ACTIONS_TOKEN with Checks write access.',
        503,
      );
    }
    if (!repository) return jsonError('repository must be in the form owner/repository.', 400);

    const payload = buildCheckRunPayload({
      name: `CrashLab · ${body.campaign}`,
      headSha: body.headSha,
      status: body.status,
      title: body.title,
      summary: body.summary,
      text: body.text,
      detailsUrl: body.detailsUrl,
      externalId: body.externalId,
      ...(body.status === 'running' ? { startedAt: new Date().toISOString() } : {}),
      ...(body.status !== 'queued' && body.status !== 'running'
        ? { completedAt: new Date().toISOString() }
        : {}),
    });

    const client = createChecksClient();
    const result = body.checkRunId
      ? await client.updateCheckRun(
          token,
          repository.owner,
          repository.repo,
          body.checkRunId,
          payload,
        )
      : await client.createCheckRun(token, repository.owner, repository.repo, payload);

    return successResponse(result, { status: body.checkRunId ? 200 : 201 });
  },
);
