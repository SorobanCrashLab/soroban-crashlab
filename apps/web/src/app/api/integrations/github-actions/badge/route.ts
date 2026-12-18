/**
 * GET /api/integrations/github-actions/badge (#2201)
 *
 * README badge: `![CrashLab](https://crashlab.dev/api/integrations/github-actions/badge?status=passing)`
 * Served as a cacheable SVG; renders "unknown" for invalid status values
 * rather than failing the image.
 */

import { withRouteErrorHandling } from '@/lib/route-handler';
import {
  badgeResponseHeaders,
  normalizeBadgeStatus,
  renderStatusBadge,
} from '@/integrations/github-actions/badgeGenerator';

async function getHandler(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const status = normalizeBadgeStatus(params.get('status') ?? params.get('lastRun'));
  const crashRateParam = params.get('crashRate');
  const crashRate =
    crashRateParam !== null && crashRateParam.trim() !== ''
      ? Number(crashRateParam)
      : undefined;

  const svg = renderStatusBadge({
    label: params.get('label') ?? 'crashlab',
    status,
    crashRate: crashRate !== undefined && Number.isFinite(crashRate) ? crashRate : undefined,
  });

  return new Response(svg, { status: 200, headers: badgeResponseHeaders() });
}

export const GET = withRouteErrorHandling(
  'GET /api/integrations/github-actions/badge',
  getHandler,
  'Unable to render the CrashLab badge.',
);
