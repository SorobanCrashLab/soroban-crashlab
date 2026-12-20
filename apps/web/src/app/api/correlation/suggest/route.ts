/**
 * GET /api/correlation/suggest?focus=<artifactId>&limit=N&min=0.3
 *
 * Returns explainable correlation suggestions (confidence + rationale),
 * ordered deterministically. Weights adapt to confirm/reject feedback strictly
 * within the caller's tenant workspace(s).
 */

import { NextRequest, NextResponse } from 'next/server';
import { learnWeights, suggestLinks } from '@/lib/correlation/engine';
import { TenantIsolationError } from '@/lib/correlation/model';
import { accessFromHeaders, correlationStore } from '@/lib/correlation/store';

export async function GET(request: NextRequest) {
  let access;
  try {
    access = accessFromHeaders(request.headers);
  } catch (err) {
    if (err instanceof TenantIsolationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }

  const params = request.nextUrl.searchParams;
  const scopedRawArtifacts = correlationStore.listRawArtifactsForAccess(access);
  const visible = correlationStore.listArtifacts(access);
  const visibleIds = new Set(visible.map((a) => a.id));
  const existing = correlationStore.listLinks(access);
  const limit = Math.min(Math.max(parseInt(params.get('limit') ?? '50', 10) || 50, 1), 200);

  // Score only on artifacts and feedback within the caller's tenant scope so
  // foreign tenants cannot leak metadata or influence learned weights.
  const suggestions = suggestLinks(scopedRawArtifacts, {
    weights: learnWeights(existing),
    existing,
    focusId: params.get('focus') ?? undefined,
    minConfidence: Number(params.get('min')) || undefined,
  })
    .filter((l) => visibleIds.has(l.from) && visibleIds.has(l.to))
    .slice(0, limit);

  return NextResponse.json({ suggestions });
}
