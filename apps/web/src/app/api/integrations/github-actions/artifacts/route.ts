/**
 * POST /api/integrations/github-actions/artifacts (#2201)
 *
 * Ingests an artifact uploaded by `actions/upload-artifact`: validates the
 * metadata, downloads the archive (resumable, size-capped) and classifies it
 * as corpus / crash bundle / coverage.
 */

import { z } from 'zod';
import { successResponse } from '@/lib/api-response-utils';
import { createRouteHandler, jsonError } from '@/lib/route-handler';
import { ingestArtifact } from '@/integrations/github-actions/artifactIngestion';
import { repositoryPattern } from '@/integrations/github-actions/inputs';

const artifactSchema = z.object({
  repository: z.string().regex(repositoryPattern),
  artifact: z.object({
    id: z.number().int().nonnegative().default(0),
    name: z.string().min(1).max(256),
    sizeInBytes: z.number().int().nonnegative().default(0),
    archiveDownloadUrl: z.string().url(),
    expired: z.boolean().optional(),
  }),
  resumeFrom: z.number().int().nonnegative().optional(),
});

function getGithubToken(): string | null {
  return process.env.GITHUB_ACTIONS_TOKEN ?? process.env.GITHUB_TOKEN ?? null;
}

export const POST = createRouteHandler(
  {
    label: 'POST /api/integrations/github-actions/artifacts',
    fallbackMessage: 'Unable to ingest the GitHub Actions artifact.',
    bodySchema: artifactSchema,
  },
  async (_request, { body }) => {
    const token = getGithubToken();
    if (!token) {
      return jsonError(
        'GitHub Actions is not configured. Set GITHUB_ACTIONS_TOKEN with Actions read access.',
        503,
      );
    }

    const result = await ingestArtifact(body.artifact, token, { resumeFrom: body.resumeFrom });
    return successResponse({ repository: body.repository, ...result }, { status: 201 });
  },
);
