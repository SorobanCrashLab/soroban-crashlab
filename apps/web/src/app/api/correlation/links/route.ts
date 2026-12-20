/**
 * GET  /api/correlation/links  - artifacts (redacted per caller), confirmed/rejected
 *                                links, investigation sets, audit trail (all tenant-scoped)
 * POST /api/correlation/links  - {action: "confirm"|"reject", link}
 *                                {action: "link", from, to} | {action: "unlink", id}
 *                                {action: "create_set"|"update_set", ...} | {action:"bundle", id}
 */

import { checkRequestSize } from '@/lib/request-size-limits';
import { NextRequest, NextResponse } from 'next/server';
import { buildEvidenceBundle, decide, manualLink } from '@/lib/correlation/engine';
import { accessFromHeaders, correlationStore } from '@/lib/correlation/store';
import {
  TenantIsolationError,
  type CorrelationLink,
  type InvestigationSet,
} from '@/lib/correlation/model';

function parseAccess(headers: Headers) {
  try {
    return { access: accessFromHeaders(headers), error: null };
  } catch (err) {
    if (err instanceof TenantIsolationError) {
      return { access: null, error: NextResponse.json({ error: err.message }, { status: 400 }) };
    }
    throw err;
  }
}

export async function GET(request: NextRequest) {
  const parsed = parseAccess(request.headers);
  if (parsed.error || !parsed.access) return parsed.error!;
  const access = parsed.access;

  return NextResponse.json({
    artifacts: correlationStore.listArtifacts(access),
    links: correlationStore.listLinks(access),
    sets: correlationStore.listSets(access),
    audit: correlationStore.listAudit(access, 100),
  });
}

export async function POST(request: NextRequest) {
  // Shared body-size guard (#1572): bound hostile payloads before parsing.
  const sizeError = checkRequestSize(request);
  if (sizeError) return sizeError;

  const parsed = parseAccess(request.headers);
  if (parsed.error || !parsed.access) return parsed.error!;
  const access = parsed.access;

  if (!access.canWrite) {
    return NextResponse.json({ error: 'Responder or maintainer role required' }, { status: 403 });
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });

  const known = new Set(correlationStore.artifacts.map((a) => a.id));
  const rawScopedArtifacts = correlationStore.listRawArtifactsForAccess(access);
  const artifactWorkspace = new Map(rawScopedArtifacts.map((a) => [a.id, a.workspace]));
  const visible = new Set(correlationStore.listArtifacts(access).map((a) => a.id));
  const now = new Date().toISOString();

  const log = (
    tenantId: string,
    action: 'link_created' | 'link_confirmed' | 'link_rejected' | 'link_removed' | 'set_created' | 'set_updated',
    extra: { linkId?: string; setId?: string },
  ) => correlationStore.appendAudit(tenantId, { at: now, actor: access.actor, action, ...extra });

  try {
    switch (body.action) {
      case 'confirm':
      case 'reject': {
        const link = body.link as CorrelationLink | undefined;
        if (!link || !known.has(link.from) || !known.has(link.to)) {
          return NextResponse.json({ error: 'Unknown artifacts' }, { status: 400 });
        }
        if (!visible.has(link.from) || !visible.has(link.to)) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
        const fromWs = artifactWorkspace.get(link.from);
        const toWs = artifactWorkspace.get(link.to);
        if (!fromWs || fromWs !== toWs) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
        const decided = correlationStore.putLink(
          fromWs,
          decide(link, body.action === 'confirm' ? 'confirmed' : 'rejected', access.actor),
        );
        log(fromWs, body.action === 'confirm' ? 'link_confirmed' : 'link_rejected', { linkId: decided.id });
        return NextResponse.json({ link: decided });
      }
      case 'link': {
        const from = String(body.from);
        const to = String(body.to);
        if (from === to || !known.has(from) || !known.has(to)) {
          return NextResponse.json({ error: 'Invalid artifacts' }, { status: 400 });
        }
        if (!visible.has(from) || !visible.has(to)) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
        const fromWs = artifactWorkspace.get(from);
        const toWs = artifactWorkspace.get(to);
        if (!fromWs || fromWs !== toWs) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
        const link = correlationStore.putLink(fromWs, manualLink(from, to, access.actor, new Date(), fromWs));
        log(fromWs, 'link_created', { linkId: link.id });
        return NextResponse.json({ link }, { status: 201 });
      }
      case 'unlink': {
        const id = String(body.id);
        const existing = correlationStore.getLink(id, access);
        if (!existing) return NextResponse.json({ error: 'Link not found' }, { status: 404 });
        if (!visible.has(existing.from) || !visible.has(existing.to)) {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }
        const tenantId = existing.workspace ?? access.workspaces[0];
        correlationStore.deleteLink(id, access);
        log(tenantId, 'link_removed', { linkId: id });
        return NextResponse.json({ ok: true });
      }
      case 'create_set':
      case 'update_set': {
        const existing = body.action === 'update_set'
          ? correlationStore.getSet(String(body.id), access)
          : undefined;
        if (body.action === 'update_set' && !existing) {
          return NextResponse.json({ error: 'Set not found' }, { status: 404 });
        }
        const tenantId = existing?.workspace ?? access.workspaces[0];
        const tenantVisibleIds = new Set(
          rawScopedArtifacts.filter((a) => a.workspace === tenantId).map((a) => a.id),
        );
        const tenantLinkIds = new Set(
          correlationStore.listLinks({ ...access, workspaces: [tenantId] }).map((l) => l.id),
        );
        const artifactIds = ((body.artifactIds as string[] | undefined) ?? []).filter((id) =>
          tenantVisibleIds.has(id),
        );
        const linkIds = ((body.linkIds as string[] | undefined) ?? existing?.linkIds ?? []).filter((id) =>
          tenantLinkIds.has(id),
        );
        const set: InvestigationSet = correlationStore.putSet(tenantId, {
          id: existing?.id ?? `set-${Date.now().toString(36)}`,
          workspace: tenantId,
          name: String(body.name ?? existing?.name ?? 'Untitled investigation'),
          artifactIds,
          linkIds,
          tags: (body.tags as string[] | undefined) ?? existing?.tags ?? [],
          createdBy: existing?.createdBy ?? access.actor,
          createdAt: existing?.createdAt ?? now,
        });
        log(tenantId, existing ? 'set_updated' : 'set_created', { setId: set.id });
        return NextResponse.json({ set }, { status: existing ? 200 : 201 });
      }
      case 'bundle': {
        const set = correlationStore.getSet(String(body.id), access);
        if (!set) return NextResponse.json({ error: 'Set not found' }, { status: 404 });
        return NextResponse.json({
          bundle: buildEvidenceBundle(
            set,
            rawScopedArtifacts,
            correlationStore.listLinks(access),
            access,
          ),
        });
      }
      default:
        return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    }
  } catch (err) {
    if (err instanceof TenantIsolationError) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    throw err;
  }
}
