import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';
import {
  GITHUB_SESSION_COOKIE,
  issueGitHubSession,
  verifyGitHubSession,
} from '@/lib/github-session';
import {
  issueOidcSession,
  OIDC_SESSION_COOKIE,
  verifyOidcSession,
} from '@/lib/auth/oidc-session';
import { InMemoryRecordDriver, resetRecordDriver, setRecordDriver } from '@/lib/storage/record-driver';
import { getAuditLog, resetAuditLog } from '@/lib/audit';

describe('POST /api/auth/logout', () => {
  const originalGitHubSecret = process.env.CRASHLAB_GITHUB_SESSION_SECRET;
  const originalOidcSecret = process.env.CRASHLAB_OIDC_SESSION_SECRET;

  beforeEach(() => {
    process.env.CRASHLAB_GITHUB_SESSION_SECRET = 'github-test-secret';
    process.env.CRASHLAB_OIDC_SESSION_SECRET = 'oidc-test-secret';
    setRecordDriver(new InMemoryRecordDriver());
    resetAuditLog();
  });

  afterEach(() => {
    if (originalGitHubSecret === undefined) delete process.env.CRASHLAB_GITHUB_SESSION_SECRET;
    else process.env.CRASHLAB_GITHUB_SESSION_SECRET = originalGitHubSecret;
    if (originalOidcSecret === undefined) delete process.env.CRASHLAB_OIDC_SESSION_SECRET;
    else process.env.CRASHLAB_OIDC_SESSION_SECRET = originalOidcSecret;
    resetRecordDriver();
  });

  it('revokes the presented session and clears the session cookies', async () => {
    const githubSession = (await issueGitHubSession('octocat'))!;
    const oidcSession = (await issueOidcSession('oidc-user'))!;
    const request = new NextRequest('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: {
        cookie: `${GITHUB_SESSION_COOKIE}=${githubSession}; ${OIDC_SESSION_COOKIE}=${oidcSession}`,
      },
    });

    const response = await POST(request);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await verifyGitHubSession(githubSession)).toBeNull();
    expect(await verifyOidcSession(oidcSession)).toBeNull();
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('audits each revocation with the identity and a non-secret session reference (#2524)', async () => {
    const githubSession = (await issueGitHubSession('octocat'))!;
    const oidcSession = (await issueOidcSession('oidc-user'))!;
    await POST(
      new NextRequest('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { cookie: `${GITHUB_SESSION_COOKIE}=${githubSession}; ${OIDC_SESSION_COOKIE}=${oidcSession}` },
      }),
    );

    const entries = getAuditLog().list().filter((entry) => entry.action === 'auth.logout');
    expect(entries.map((entry) => entry.actor).sort()).toEqual(['github:octocat', 'oidc:oidc-user']);
    for (const entry of entries) expect(entry.target).toMatch(/^session:[a-f0-9]{16}$/);
    const serialised = JSON.stringify(getAuditLog().list());
    expect(serialised).not.toContain(githubSession.split('.')[0]);
    expect(serialised).not.toContain(oidcSession.split('.')[0]);
    expect(getAuditLog().verify().status).toBe('intact');
  });

  it('does not audit a logout that revoked nothing', async () => {
    const oidcSession = (await issueOidcSession('oidc-user'))!;
    const request = () =>
      new NextRequest('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { cookie: `${OIDC_SESSION_COOKIE}=${oidcSession}` },
      });
    expect((await POST(request())).status).toBe(200);
    expect((await POST(request())).status).toBe(200);
    expect(getAuditLog().list().filter((entry) => entry.action === 'auth.logout')).toHaveLength(1);
  });

  it('fails closed and audits the failure when the revocation list cannot be written', async () => {
    const driver = new InMemoryRecordDriver();
    setRecordDriver(driver);
    const oidcSession = (await issueOidcSession('oidc-user'))!;
    driver.putRecord = async () => {
      throw new Error('store outage');
    };

    const response = await POST(
      new NextRequest('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { cookie: `${OIDC_SESSION_COOKIE}=${oidcSession}` },
      }),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(getAuditLog().list()).toMatchObject([
      { action: 'auth.logout.failed', target: 'session:oidc', metadata: { provider: 'oidc' } },
    ]);
  });
});
