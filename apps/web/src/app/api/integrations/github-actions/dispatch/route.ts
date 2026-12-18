/**
 * POST /api/integrations/github-actions/dispatch (#2201)
 *
 * Triggers a `workflow_dispatch` run for a linked repository. This is the
 * endpoint the dashboard's "Run campaign" button and the CrashLab CLI use.
 */

import { successResponse } from '@/lib/api-response-utils';
import { createRouteHandler, jsonError } from '@/lib/route-handler';
import { createWorkflowDispatchClient } from '@/integrations/github-actions/dispatchClient';
import { dispatchWorkflowSchema } from '@/integrations/github-actions/inputs';

function getGithubToken(): string | null {
  return process.env.GITHUB_ACTIONS_TOKEN ?? process.env.GITHUB_TOKEN ?? null;
}

export const POST = createRouteHandler(
  {
    label: 'POST /api/integrations/github-actions/dispatch',
    fallbackMessage: 'Unable to dispatch the GitHub Actions workflow.',
    bodySchema: dispatchWorkflowSchema,
  },
  async (_request, { body }) => {
    const token = getGithubToken();
    if (!token) {
      return jsonError(
        'GitHub Actions is not configured. Set GITHUB_ACTIONS_TOKEN with Actions write access.',
        503,
      );
    }

    const client = createWorkflowDispatchClient();
    const result = await client.dispatch(token, body);
    return successResponse(result, { status: 202 });
  },
);
