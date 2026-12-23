import { NextRequest, NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api-response-utils';
import { recordAuditEvent } from '@/lib/audit';
import { GITHUB_SESSION_COOKIE, revokeGitHubSession } from '@/lib/github-session';
import {
  OIDC_SESSION_COOKIE,
  revokeOidcSession,
} from '@/lib/auth/oidc-session';
import type { ServerSessionProvider, ServerSessionRevocation } from '@/lib/auth/server-session';

function clearSessionCookies(response: NextResponse): NextResponse {
  const secure = process.env.NODE_ENV === 'production';
  const names = new Set([
    GITHUB_SESSION_COOKIE,
    OIDC_SESSION_COOKIE,
    'crashlab_github_session',
    'crashlab_oidc_session',
  ]);
  for (const name of names) {
    response.cookies.set(name, '', {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
    });
  }
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/**
 * Every revocation and every failed attempt lands in the audit log (#2524).
 * Cookies that named no live session revoke nothing and are not recorded.
 */
function auditRevocation(
  provider: ServerSessionProvider,
  presented: boolean,
  result: PromiseSettledResult<ServerSessionRevocation>,
): void {
  if (!presented) return;
  if (result.status === 'rejected') {
    recordAuditEvent({
      action: 'auth.logout.failed',
      target: `session:${provider}`,
      metadata: { provider, reason: 'session_store_unavailable' },
    });
    return;
  }
  if (!result.value.revoked) return;
  recordAuditEvent({
    action: 'auth.logout',
    actor: `${provider}:${result.value.identity}`,
    target: `session:${result.value.session}`,
    metadata: { provider },
  });
}

/** POST /api/auth/logout: put the presented sessions on the shared revocation list. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const githubCookie = request.cookies.get(GITHUB_SESSION_COOKIE)?.value;
  const oidcCookie = request.cookies.get(OIDC_SESSION_COOKIE)?.value;

  const [github, oidc] = await Promise.allSettled([
    revokeGitHubSession(githubCookie),
    revokeOidcSession(oidcCookie),
  ]);
  auditRevocation('github', Boolean(githubCookie), github);
  auditRevocation('oidc', Boolean(oidcCookie), oidc);

  const failed = github.status === 'rejected' || oidc.status === 'rejected';
  const response = failed
    ? errorResponse('Session storage is unavailable; logout could not be confirmed.', 503)
    : NextResponse.json({ ok: true });
  return clearSessionCookies(response);
}
