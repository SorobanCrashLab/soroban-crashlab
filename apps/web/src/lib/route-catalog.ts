/**
 * lib/route-catalog — declarative route capability registry (#1817).
 *
 * Single source of truth for which routes exist and what they require. The
 * central guard (`route-guard.ts`) consults this catalog on every API request:
 * a request whose (method, path) has no entry here is denied outright, so a new
 * route handler cannot ship without a deliberate registration — forgetting is a
 * test failure, not a silent authorization hole.
 *
 * Each entry declares:
 *  - `authClass`   — public (no credential), session (role-based), or token.
 *  - `requiredCapability` — the role a mutating request must satisfy, plus the
 *    token scopes a token must carry. Read-only requests are not role-gated
 *    (the exhaustive capability matrix is W5-C12).
 *  - `rateLimitClass` — the bucket the request belongs to.
 *
 * The role values mirror the historical `ROUTE_ROLE_RULES` table exactly; this
 * module is now that table's home.
 */

import type { ApiTokenScope } from './storage/api-token-store';
import type { UserRole } from './storage/role-store';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';

export type AuthClass = 'public' | 'session' | 'token';

export type RateLimitClass = 'default' | 'strict' | 'lenient' | 'none';

export interface RouteCapability {
  role?: UserRole;
  scopes?: ApiTokenScope[];
}

export interface RouteCatalogEntry {
  method: HttpMethod;
  path: string;
  authClass: AuthClass;
  requiredCapability: RouteCapability | null;
  rateLimitClass: RateLimitClass;
  tags?: string[];
}

const r = (
  method: HttpMethod,
  path: string,
  authClass: AuthClass,
  requiredCapability: RouteCapability | null = null,
  rateLimitClass: RateLimitClass = 'default',
  tags: string[] = [],
): RouteCatalogEntry => ({
  method,
  path,
  authClass,
  requiredCapability,
  rateLimitClass,
  tags,
});

export const ROUTE_CATALOG: RouteCatalogEntry[] = [
  r('GET', '/api/artifacts', 'session', null, 'default'),
  r('POST', '/api/artifacts', 'session', { role: 'analyst' }, 'default'),
  // Artifact storage & provenance manager (#2342). Static segments are listed
  // before `/api/artifacts/[id]`, which would otherwise match them first.
  // Handlers narrow further by role (holds/policies/approvals: maintainer).
  r('GET', '/api/artifacts/browse', 'session', null, 'default'),
  r('GET', '/api/artifacts/metadata', 'session', null, 'default'),
  r('POST', '/api/artifacts/metadata', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/artifacts/lineage', 'session', null, 'default'),
  r('GET', '/api/artifacts/retention', 'session', null, 'default'),
  r('POST', '/api/artifacts/retention', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/artifacts/holds', 'session', null, 'default'),
  r('POST', '/api/artifacts/holds', 'session', { role: 'maintainer' }, 'default'),
  r('DELETE', '/api/artifacts/[id]', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/artifacts/[id]', 'session', null, 'default'),
  r('POST', '/api/artifacts/validate', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/audit', 'session', null, 'default'),
  r('POST', '/api/audit/checkpoint', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/audit/export', 'session', null, 'default'),
  r('GET', '/api/auth/github/callback', 'public', null, 'default'),
  r('GET', '/api/auth/github/login', 'public', null, 'default'),
  r('GET', '/api/auth/oidc/callback', 'public', null, 'default'),
  r('GET', '/api/auth/oidc/start', 'public', null, 'default'),
  r('POST', '/api/campaigns', 'session', { role: 'maintainer' }, 'default'),
  r('GET', '/api/capacity', 'public', null, 'default'),
  // CI Checks & Quality Gates Dashboard (#2314): read-only, session-scoped.
  // The handlers additionally project the payload by the principal's role.
  r('GET', '/api/ci/runs', 'session', null, 'default'),
  r('GET', '/api/ci/gates', 'session', null, 'default'),
  r('POST', '/api/capacity/usage', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/database/migrations', 'session', null, 'default'),
  r('POST', '/api/database/migrations', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/health', 'public', null, 'none'),
  r('GET', '/api/health/liveness', 'public', null, 'none'),
  r('GET', '/api/health/metrics', 'token', null, 'none'),
  // Structured log query engine (#075): read-only, session-scoped, and
  // sensitive fields are masked per caller inside the handlers themselves.
  r('GET', '/api/logs/search', 'session', { scopes: ['runs:read'] }, 'lenient'),
  r('GET', '/api/logs/tail', 'session', { scopes: ['runs:read'] }, 'lenient'),
  r('GET', '/api/automation/executions', 'session', null, 'default'),
  r('GET', '/api/automation/rules', 'session', null, 'default'),
  r('POST', '/api/automation/rules', 'session', { role: 'maintainer' }, 'default'),
  r('GET', '/api/automation/rules/[ruleId]', 'session', null, 'default'),
  r('PATCH', '/api/automation/rules/[ruleId]', 'session', { role: 'maintainer' }, 'default'),
  r('DELETE', '/api/automation/rules/[ruleId]', 'session', { role: 'maintainer' }, 'default'),
  r('POST', '/api/automation/simulate', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/automation/triggers', 'session', null, 'default'),
  r('GET', '/api/integrations/ci/results', 'public', null, 'default'),
  r('POST', '/api/integrations/ci/results', 'token', { role: 'analyst', scopes: ['ci:write'] }, 'default'),
  r('GET', '/api/integrations/datadog/metrics', 'session', null, 'default'),
  r('POST', '/api/integrations/discord', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/github-actions', 'session', null, 'default'),
  r('POST', '/api/integrations/github-actions', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/github-issue', 'session', null, 'default'),
  r('GET', '/api/integrations/grafana/annotations', 'session', null, 'default'),
  r('POST', '/api/integrations/grafana/annotations', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/grafana/config', 'session', null, 'default'),
  r('POST', '/api/integrations/grafana/config', 'token', { role: 'maintainer' }, 'default'),
  r('POST', '/api/integrations/grafana/test-connection', 'token', { role: 'maintainer' }, 'default'),
  r('POST', '/api/integrations/jira', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/jira/[issueKey]', 'session', null, 'default'),
  r('POST', '/api/integrations/jira/[issueKey]', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/linear/[issueId]', 'session', null, 'default'),
  r('GET', '/api/integrations/pagerduty/alerts', 'session', null, 'default'),
  r('POST', '/api/integrations/pagerduty/alerts', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/pagerduty/config', 'session', null, 'default'),
  r('POST', '/api/integrations/pagerduty/config', 'token', { role: 'maintainer' }, 'default'),
  r('POST', '/api/integrations/pagerduty/test-connection', 'token', { role: 'maintainer' }, 'default'),
  r('POST', '/api/integrations/pagerduty/trigger', 'token', { role: 'analyst' }, 'default'),
  r('POST', '/api/integrations/pagerduty/webhook', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/prometheus/health', 'public', null, 'default'),
  r('POST', '/api/integrations/slack', 'token', { role: 'analyst' }, 'default'),
  r('POST', '/api/integrations/slack/interactivity', 'token', { role: 'analyst' }, 'default'),
  r('GET', '/api/integrations/smtp/config', 'session', null, 'default'),
  r('POST', '/api/integrations/smtp/config', 'token', { role: 'maintainer' }, 'default'),
  r('GET', '/api/integrations/smtp/history', 'session', null, 'default'),
  r('POST', '/api/integrations/smtp/send', 'token', { role: 'analyst' }, 'default'),
  r('POST', '/api/integrations/smtp/test-connection', 'token', { role: 'maintainer' }, 'default'),
  r('GET', '/api/networks', 'session', null, 'default'),
  r('POST', '/api/networks', 'session', { role: 'maintainer' }, 'default'),
  r('DELETE', '/api/networks/[id]', 'session', { role: 'maintainer' }, 'default'),
  r('GET', '/api/networks/active', 'session', null, 'default'),
  r('PUT', '/api/networks/active', 'session', { role: 'maintainer' }, 'default'),
  r('GET', '/api/notifications', 'session', null, 'default'),
  r('GET', '/api/openapi', 'public', null, 'default'),
  // Visual query builder (#2339): read-only execution over POST (the query is
  // a JSON body). The handler re-validates with the caller's role and redacts
  // restricted fields, so analysts may run but never read restricted values.
  r('POST', '/api/query-builder/run', 'session', { role: 'analyst', scopes: ['runs:read'] }, 'default'),
  // Chaos experiments (#2340). Mutations need analyst; approvals and
  // staging/prod starts are maintainer-only, enforced by the lifecycle rules.
  r('GET', '/api/chaos/experiments', 'session', null, 'default'),
  r('POST', '/api/chaos/experiments', 'session', { role: 'analyst' }, 'strict'),
  r('GET', '/api/chaos/experiments/[id]/control', 'session', null, 'default'),
  r('POST', '/api/chaos/experiments/[id]/control', 'session', { role: 'analyst' }, 'strict'),
  // Session replay (#2341): ingest is high-volume (lenient bucket); viewing
  // captured sessions needs a signed-in user or a signed share token, and
  // minting share links is maintainer-only — both enforced in the handler.
  r('GET', '/api/session-replay', 'session', null, 'default'),
  r('POST', '/api/session-replay', 'session', { role: 'analyst' }, 'lenient'),
  r('GET', '/api/runs', 'session', { scopes: ['runs:read'] }, 'default'),
  r('POST', '/api/runs', 'session', { role: 'analyst', scopes: ['runs:write'] }, 'default'),
  r('GET', '/api/runs/[id]', 'session', { scopes: ['runs:read'] }, 'default'),
  // Reserved policy: the destructive verb is pre-registered at maintainer so a
  // future DELETE handler cannot land under the permissive fallback.
  r('DELETE', '/api/runs/[id]', 'session', { role: 'maintainer', scopes: ['runs:write'] }, 'default'),
  r('DELETE', '/api/runs/[id]/annotations', 'session', { role: 'analyst', scopes: ['runs:write'] }, 'default'),
  r('GET', '/api/runs/[id]/annotations', 'session', { scopes: ['runs:read'] }, 'default'),
  r('POST', '/api/runs/[id]/annotations', 'session', { role: 'analyst', scopes: ['runs:write'] }, 'default'),
  r('DELETE', '/api/runs/[id]/issues', 'session', { role: 'analyst', scopes: ['runs:write'] }, 'default'),
  r('GET', '/api/runs/[id]/issues', 'session', { scopes: ['runs:read'] }, 'default'),
  r('POST', '/api/runs/[id]/issues', 'session', { role: 'analyst', scopes: ['runs:write'] }, 'default'),
  r('POST', '/api/runs/[id]/replay', 'session', { role: 'maintainer', scopes: ['runs:write'] }, 'default'),
  r('GET', '/api/runs/[id]/replay-history', 'session', { scopes: ['runs:read'] }, 'default'),
  r('GET', '/api/runs/[id]/stream', 'session', { scopes: ['runs:read'] }, 'default'),
  r('GET', '/api/runs/[id]/state', 'session', { scopes: ['runs:read'] }, 'default'),
  r('DELETE', '/api/runs/[id]/tags', 'session', { role: 'analyst', scopes: ['runs:write'] }, 'default'),
  r('GET', '/api/runs/[id]/tags', 'session', { scopes: ['runs:read'] }, 'default'),
  r('POST', '/api/runs/[id]/tags', 'session', { role: 'analyst', scopes: ['runs:write'] }, 'default'),
  r('GET', '/api/schedules', 'session', null, 'default'),
  r('POST', '/api/schedules', 'session', { role: 'analyst' }, 'default'),
  r('DELETE', '/api/schedules/[id]', 'session', { role: 'analyst' }, 'default'),
  r('PUT', '/api/schedules/[id]', 'session', { role: 'analyst' }, 'default'),
  r('POST', '/api/schedules/tick', 'session', { role: 'analyst' }, 'default'),
  r('GET', '/api/sentry/config', 'session', null, 'default'),
  r('POST', '/api/sentry/config', 'session', { role: 'maintainer' }, 'default'),
  r('GET', '/api/sentry/reports', 'session', null, 'default'),
  r('POST', '/api/sentry/test-connection', 'session', { role: 'maintainer' }, 'default'),
  r('GET', '/api/settings/alerting', 'session', { scopes: ['settings:read'] }, 'default'),
  r('PUT', '/api/settings/alerting', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  // Reserved policy: any mutating verb on the settings surface is maintainer,
  // including verbs without a handler today. Keeps the historical matrix.
  r('POST', '/api/settings/alerting', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  r('GET', '/api/settings/notifications', 'session', { scopes: ['settings:read'] }, 'default'),
  r('POST', '/api/settings/notifications', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  r('DELETE', '/api/settings/roles', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  r('GET', '/api/settings/roles', 'session', { scopes: ['settings:read'] }, 'default'),
  r('POST', '/api/settings/roles', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  r('GET', '/api/settings/roles/audit', 'session', { scopes: ['settings:read'] }, 'default'),
  r('GET', '/api/settings/roles/me', 'session', { scopes: ['settings:read'] }, 'default'),
  r('GET', '/api/settings/tokens', 'session', { scopes: ['settings:read'] }, 'default'),
  r('POST', '/api/settings/tokens', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  r('POST', '/api/settings/tokens/[id]/revoke', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  r('POST', '/api/settings/tokens/[id]/rotate', 'session', { role: 'maintainer', scopes: ['settings:write'] }, 'default'),
  r('GET', '/api/uploadthing', 'token', null, 'default'),
  r('POST', '/api/uploadthing', 'token', { role: 'analyst' }, 'default'),
  r('DELETE', '/api/webhooks', 'token', { role: 'maintainer', scopes: ['webhook:write'] }, 'default'),
  r('GET', '/api/webhooks', 'token', { scopes: ['webhook:read'] }, 'default'),
  r('PATCH', '/api/webhooks', 'token', { role: 'analyst', scopes: ['webhook:write'] }, 'default'),
  r('POST', '/api/webhooks', 'token', { role: 'maintainer', scopes: ['webhook:write'] }, 'default'),
  r('GET', '/api/webhooks/history', 'token', { scopes: ['webhook:read'] }, 'default'),
  r('POST', '/api/webhooks/recovery', 'token', { role: 'maintainer', scopes: ['webhook:write'] }, 'default'),
  r('POST', '/api/webhooks/retry', 'token', { role: 'maintainer', scopes: ['webhook:write'] }, 'default'),
  r('GET', '/api/webhooks/signing-secrets', 'token', { scopes: ['webhook:read'] }, 'default'),
  r('POST', '/api/webhooks/signing-secrets/[keyId]/revoke-grace', 'token', { role: 'maintainer', scopes: ['webhook:write'] }, 'default'),
  r('POST', '/api/webhooks/signing-secrets/rotate', 'token', { role: 'maintainer', scopes: ['webhook:write'] }, 'default'),

  // Admin API routes
  r('GET', '/api/admin/quotas', 'token', { role: 'maintainer', scopes: ['admin:read'] }, 'default'),
  r('POST', '/api/admin/quotas', 'token', { role: 'maintainer', scopes: ['admin:write'] }, 'default'),
  r('DELETE', '/api/admin/quotas', 'token', { role: 'maintainer', scopes: ['admin:write'] }, 'default'),
  r('GET', '/api/admin/abuse', 'token', { role: 'maintainer', scopes: ['admin:read'] }, 'default'),
  r('POST', '/api/admin/abuse', 'token', { role: 'maintainer', scopes: ['admin:write'] }, 'default'),
  r('DELETE', '/api/admin/abuse', 'token', { role: 'maintainer', scopes: ['admin:write'] }, 'default'),  r('DELETE', '/api/abac/policies/[id]', 'session', null, 'default'),
  r('DELETE', '/api/accessibility/preferences', 'session', null, 'default'),
  r('DELETE', '/api/filters/saved-views', 'session', null, 'default'),
  r('GET', '/api/a11y-compliance/findings', 'session', null, 'default'),
  r('GET', '/api/abac/me', 'session', null, 'default'),
  r('GET', '/api/abac/policies', 'session', null, 'default'),
  r('GET', '/api/abac/policies/[id]', 'session', null, 'default'),
  r('GET', '/api/accessibility/preferences', 'session', null, 'default'),
  r('GET', '/api/artifacts/[id]/preview', 'session', null, 'default'),
  r('GET', '/api/audit/correlations', 'session', null, 'default'),
  r('GET', '/api/audit/search', 'session', null, 'default'),
  r('GET', '/api/bulk-jobs/[id]', 'session', null, 'default'),
  r('GET', '/api/campaigns/[id]/fees', 'session', null, 'default'),
  r('GET', '/api/campaigns/[id]/timeline', 'session', null, 'default'),
  // Campaign state machine (#2526): the only API path that changes status.
  r('POST', '/api/campaigns/[id]/status', 'session', { role: 'maintainer' }, 'default'),
  r('GET', '/api/contracts/spec', 'session', null, 'default'),
  r('GET', '/api/contracts/storage', 'session', null, 'default'),
  r('GET', '/api/correlation/links', 'session', null, 'default'),
  r('GET', '/api/correlation/suggest', 'session', null, 'default'),
  r('GET', '/api/developer/collections', 'session', null, 'default'),
  r('GET', '/api/developer/history', 'session', null, 'default'),
  r('GET', '/api/diagrams', 'session', null, 'default'),
  r('GET', '/api/escalation-policies', 'session', null, 'default'),
  r('GET', '/api/experiments/guardrails', 'session', null, 'default'),
  r('GET', '/api/experiments/metrics', 'session', null, 'default'),
  r('GET', '/api/exports', 'session', null, 'default'),
  r('GET', '/api/filters/saved-views', 'session', null, 'default'),
  r('GET', '/api/filters/suggestions', 'session', null, 'default'),
  r('GET', '/api/help/announcements', 'session', null, 'default'),
  r('GET', '/api/help/search', 'session', null, 'default'),
  r('GET', '/api/incidents', 'session', null, 'default'),
  r('GET', '/api/incidents/[id]', 'session', null, 'default'),
  r('GET', '/api/incidents/[id]/postmortem', 'session', null, 'default'),
  r('GET', '/api/incidents/[id]/timeline', 'session', null, 'default'),
  r('GET', '/api/integrations/issues/mappings', 'session', null, 'default'),
  r('GET', '/api/integrations/issues/providers', 'session', null, 'default'),
  r('GET', '/api/notification-rules', 'session', null, 'default'),
  r('GET', '/api/onboarding/progress', 'session', null, 'default'),
  r('GET', '/api/ops/correlations', 'session', null, 'default'),
  r('GET', '/api/ops/health-summary', 'session', null, 'default'),
  r('GET', '/api/ops/incidents', 'session', null, 'default'),
  r('GET', '/api/ops/metrics', 'session', null, 'default'),
  r('GET', '/api/perf-metrics/summary', 'session', null, 'default'),
  r('GET', '/api/regression-matrix', 'session', null, 'default'),
  r('GET', '/api/releases', 'session', null, 'default'),
  r('GET', '/api/releases/[id]/gates', 'session', null, 'default'),
  r('GET', '/api/replay-jobs/[id]', 'session', null, 'default'),
  r('GET', '/api/replay-jobs/[id]/stream', 'session', null, 'default'),
  r('GET', '/api/reports', 'session', null, 'default'),
  r('GET', '/api/reproducers', 'session', null, 'default'),
  r('GET', '/api/runbooks', 'session', null, 'default'),
  r('GET', '/api/runbooks/executions', 'session', null, 'default'),
  r('GET', '/api/runs/[id]/clusters', 'session', null, 'default'),
  r('GET', '/api/runs/[id]/fee-summary', 'session', null, 'default'),
  r('GET', '/api/runs/[id]/profile', 'session', null, 'default'),
  r('GET', '/api/runs/compare', 'session', null, 'default'),
  r('GET', '/api/runs/search', 'session', null, 'default'),
  r('GET', '/api/runs/stream', 'session', null, 'default'),
  r('GET', '/api/saved-views', 'session', null, 'default'),
  r('GET', '/api/saved-views/[id]', 'session', null, 'default'),
  r('GET', '/api/saved-views/[id]/versions', 'session', null, 'default'),
  r('GET', '/api/share-links', 'session', null, 'default'),
  r('GET', '/api/share-links/[id]', 'session', null, 'default'),
  r('GET', '/api/strategies', 'session', null, 'default'),
  r('GET', '/api/strategies/experiments', 'session', null, 'default'),
  r('GET', '/api/tokens/[id]/usage', 'session', null, 'default'),
  r('GET', '/api/topology', 'session', null, 'default'),
  r('GET', '/api/triage/board', 'session', null, 'default'),
  r('GET', '/api/triage/collaborative/yjs-websocket', 'session', null, 'default'),
  r('GET', '/api/triage/items', 'session', null, 'default'),
  r('GET', '/api/triage/queue', 'session', null, 'default'),
  r('GET', '/api/triage/sla', 'session', null, 'default'),
  r('GET', '/api/visual-snapshots/reviews', 'session', null, 'default'),
  r('GET', '/api/visual-snapshots/runs', 'session', null, 'default'),
  r('GET', '/api/whiteboards', 'session', null, 'default'),
  r('PATCH', '/api/a11y-compliance/findings', 'session', null, 'default'),
  r('PATCH', '/api/escalation-policies', 'session', null, 'default'),
  r('PATCH', '/api/notification-rules', 'session', null, 'default'),
  r('PATCH', '/api/reports', 'session', null, 'default'),
  r('POST', '/api/a11y-compliance/findings', 'session', null, 'default'),
  r('POST', '/api/abac/check', 'session', null, 'default'),
  r('POST', '/api/abac/policies', 'session', null, 'default'),
  r('POST', '/api/abac/policies/[id]/activate', 'session', null, 'default'),
  r('POST', '/api/accessibility/preferences', 'session', null, 'default'),
  r('POST', '/api/auth/logout', 'session', null, 'default'),
  r('POST', '/api/bulk-jobs', 'session', null, 'default'),
  r('POST', '/api/bulk-jobs/[id]/retry', 'session', null, 'default'),
  r('POST', '/api/contracts/spec', 'session', null, 'default'),
  r('POST', '/api/contracts/storage', 'session', null, 'default'),
  r('POST', '/api/correlation/links', 'session', null, 'default'),
  r('POST', '/api/csp-report', 'session', null, 'default'),
  r('POST', '/api/developer/proxy', 'session', null, 'default'),
  r('POST', '/api/escalation-policies', 'session', null, 'default'),
  r('POST', '/api/exports', 'session', null, 'default'),
  r('POST', '/api/filters/count', 'session', null, 'default'),
  r('POST', '/api/filters/execute', 'session', null, 'default'),
  r('POST', '/api/filters/saved-views', 'session', null, 'default'),
  r('POST', '/api/help/feedback', 'session', null, 'default'),
  r('POST', '/api/incidents', 'session', null, 'default'),
  r('POST', '/api/incidents/[id]/postmortem', 'session', null, 'default'),
  r('POST', '/api/integrations/issues/create', 'session', null, 'default'),
  r('POST', '/api/integrations/issues/link', 'session', null, 'default'),
  r('POST', '/api/integrations/issues/sync', 'session', null, 'default'),
  r('POST', '/api/invocations/simulate', 'session', null, 'default'),
  r('POST', '/api/notification-rules', 'session', null, 'default'),
  r('POST', '/api/onboarding/progress', 'session', null, 'default'),
  r('POST', '/api/perf-metrics', 'session', null, 'default'),
  r('POST', '/api/regression-matrix', 'session', null, 'default'),
  r('POST', '/api/reports', 'session', null, 'default'),
  r('POST', '/api/reproducers/[id]/promote', 'session', null, 'default'),
  r('POST', '/api/reproducers/[id]/validate', 'session', null, 'default'),
  r('POST', '/api/runbooks', 'session', null, 'default'),
  r('POST', '/api/runbooks/executions', 'session', null, 'default'),
  r('POST', '/api/saved-views', 'session', null, 'default'),
  r('POST', '/api/share-links', 'session', null, 'default'),
  r('POST', '/api/share-links/[id]/revoke', 'session', null, 'default'),
  r('POST', '/api/share-links/[id]/rotate', 'session', null, 'default'),
  r('POST', '/api/strategies', 'session', null, 'default'),
  r('POST', '/api/strategies/experiments', 'session', null, 'default'),
  r('POST', '/api/triage/collaborative/yjs-websocket', 'session', null, 'default'),
  r('POST', '/api/triage/queue', 'session', null, 'default'),
  r('POST', '/api/triage/transitions', 'session', null, 'default'),
  r('PATCH', '/api/triage/queue', 'session', null, 'default'),
  r('POST', '/api/visual-snapshots/reviews', 'session', null, 'default'),
  r('PUT', '/api/abac/policies/[id]', 'session', null, 'default'),
  r('PUT', '/api/accessibility/preferences', 'session', null, 'default'),
  r('PUT', '/api/filters/saved-views', 'session', null, 'default'),
];

/**
 * True when `pathname` matches a catalog `path`, treating `[param]` segments as
 * single-segment wildcards. This is what lets `/api/runs/run-42` resolve to the
 * `/api/runs/[id]` registration.
 */
export function routePathMatches(pattern: string, pathname: string): boolean {
  const patternParts = pattern.split('/');
  const pathParts = pathname.split('/');
  if (patternParts.length !== pathParts.length) return false;
  return patternParts.every((part, index) => {
    if (part.startsWith('[') && part.endsWith(']')) return pathParts[index].length > 0;
    return part === pathParts[index];
  });
}

/** The catalog entry for a request, or `null` when the route is undeclared. */
export function matchRouteCatalogEntry(
  method: string,
  pathname: string,
): RouteCatalogEntry | null {
  const upper = method.toUpperCase();
  return (
    ROUTE_CATALOG.find(
      (entry) => entry.method === upper && routePathMatches(entry.path, pathname),
    ) ?? null
  );
}
