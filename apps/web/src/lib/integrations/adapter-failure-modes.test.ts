/**
 * Adapter failure suite (#2594) — drives real adapters against a programmable
 * fake provider that can answer, rate-limit, hang, or return garbage.
 */
import { describe, expect, it } from 'vitest';
import { createSlackAdapter } from './slack-webhook';
import { createGithubIssuesAdapter } from './github-issues';
import { publishCiResult, resultFromEnvironment } from './ci-regression/ci-publish';
import type { CiRegressionResult } from './ci-regression/types';

type Step =
  | { kind: 'respond'; status: number; body?: string; headers?: Record<string, string> }
  | { kind: 'hang' }
  | { kind: 'network-error'; message: string };

/** Programmable provider: each call consumes the next scripted step (last one repeats). */
function fakeProvider(script: Step[]) {
  const calls: Array<{ url: string; auth: string | null; at: number }> = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const step = script[Math.min(calls.length, script.length - 1)];
    calls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), at: Date.now() });
    if (step.kind === 'respond') {
      return Promise.resolve(new Response(step.body ?? '', { status: step.status, headers: step.headers }));
    }
    if (step.kind === 'network-error') return Promise.reject(new Error(step.message));
    // hang: settle only when the caller's abort signal fires
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (!signal) return; // unbounded caller — would hang forever; test timeout catches it
      const onAbort = () => reject(signal.reason ?? new Error('aborted'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/XXXX';
const slackConfig = { webhookUrl: SLACK_URL, channel: '#c' } as never;
const slackMessage = { text: 'hi' } as never;

describe('timeouts are bounded', () => {
  it('slack webhook gives up on a hung provider within the configured timeout', async () => {
    const p = fakeProvider([{ kind: 'hang' }]);
    const adapter = createSlackAdapter({ fetchImpl: p.fetchImpl, timeoutMs: 60 });
    const started = Date.now();
    const res = await adapter.sendNotification(slackConfig, slackMessage);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Failed to send Slack notification/);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(p.calls).toHaveLength(1); // no retry storm
  });

  it('every request gets a fresh deadline (adapter reuse after the first timeout still works)', async () => {
    const p = fakeProvider([{ kind: 'respond', status: 200, body: 'ok' }]);
    const adapter = createSlackAdapter({ fetchImpl: p.fetchImpl, timeoutMs: 40 });
    await new Promise((r) => setTimeout(r, 120)); // longer than the timeout
    const res = await adapter.sendNotification(slackConfig, slackMessage);
    expect(res).toEqual({ success: true }); // a per-adapter signal would already be aborted
  });

  it('dashboard post attaches an abort signal to every attempt', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response('', { status: 503 });
    }) as typeof fetch;
    await publishCiResult(ciResult(), ciEnv(), { fetchImpl, log: () => {}, sleep: async () => {} });
    expect(signals).toHaveLength(3);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });
});

describe('429 handling and backoff', () => {
  it('slack surfaces a 429 as a failed result, without hammering the provider', async () => {
    const p = fakeProvider([{ kind: 'respond', status: 429, body: 'rate_limited', headers: { 'Retry-After': '30' } }]);
    const res = await createSlackAdapter({ fetchImpl: p.fetchImpl }).sendNotification(slackConfig, slackMessage);
    expect(res.success).toBe(false);
    expect(res.error).toContain('429');
    expect(p.calls).toHaveLength(1);
  });

  it('dashboard publisher backs off linearly on 429 and recovers', async () => {
    const p = fakeProvider([
      { kind: 'respond', status: 429, body: 'slow down' },
      { kind: 'respond', status: 429, body: 'slow down' },
      { kind: 'respond', status: 201, body: '{}' },
    ]);
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await publishCiResult(ciResult(), ciEnv(), {
      fetchImpl: p.fetchImpl,
      log: (l) => lines.push(l),
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(code).toBe(0);
    expect(p.calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(lines.at(-1)).toBe('dashboard post: created');
  });

  it('gives up after bounded attempts when the provider keeps rate limiting', async () => {
    const p = fakeProvider([{ kind: 'respond', status: 429, body: 'no' }]);
    const sleeps: number[] = [];
    const lines: string[] = [];
    const code = await publishCiResult(ciResult(), ciEnv({ CRASHLAB_CI_REPORT_STRICT: 'true' }), {
      fetchImpl: p.fetchImpl,
      log: (l) => lines.push(l),
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(code).toBe(1);
    expect(p.calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]); // no sleep after the final attempt
    expect(lines.at(-1)).toMatch(/HTTP 429/);
  });
});

describe('malformed payloads are rejected', () => {
  const bad: Array<[string, string]> = [
    ['not json', '<html>gateway error</html>'],
    ['null body', 'null'],
    ['array body', '[]'],
    ['missing title', '{"state":"open"}'],
    ['non-string title', '{"title":42,"state":"open"}'],
    ['unknown state', '{"title":"x","state":"merged"}'],
  ];
  it.each(bad)('github issue resolver degrades to unresolved for %s', async (_name, body) => {
    const p = fakeProvider([{ kind: 'respond', status: 200, body }]);
    const res = await createGithubIssuesAdapter({ fetchImpl: p.fetchImpl }).resolveIssueLink('o', 'r', 7);
    expect(res).toEqual({ url: 'https://github.com/o/r/issues/7', title: '#7', resolved: false });
  });

  it('accepts the well-formed payload (control)', async () => {
    const p = fakeProvider([{ kind: 'respond', status: 200, body: '{"title":"T","state":"closed"}' }]);
    const res = await createGithubIssuesAdapter({ fetchImpl: p.fetchImpl }).resolveIssueLink('o', 'r', 7);
    expect(res).toMatchObject({ title: 'T', state: 'closed', resolved: true });
  });

  it('slack bot API rejects a non-JSON 200 instead of reporting success', async () => {
    const p = fakeProvider([{ kind: 'respond', status: 200, body: 'garbage' }]);
    const res = await createSlackAdapter({ fetchImpl: p.fetchImpl }).postMessage(
      { botToken: 'xoxb-123-456-abcdef', channel: 'C1' } as never,
      [],
      'fallback',
    );
    expect(res.success).toBe(false);
  });
});

describe('expired / revoked credentials', () => {
  it('slack bot API reports invalid_auth/token_expired and does not retry', async () => {
    for (const error of ['invalid_auth', 'token_expired']) {
      const p = fakeProvider([{ kind: 'respond', status: 200, body: JSON.stringify({ ok: false, error }) }]);
      const res = await createSlackAdapter({ fetchImpl: p.fetchImpl }).postMessage(
        { botToken: 'xoxb-123-456-abcdef', channel: 'C1' } as never,
        [],
        'fallback',
      );
      expect(res).toEqual({ success: false, error });
      expect(p.calls).toHaveLength(1);
    }
  });

  it('github resolver treats 401/403 as unresolved without throwing', async () => {
    for (const status of [401, 403]) {
      const p = fakeProvider([{ kind: 'respond', status, body: '{"message":"Bad credentials"}' }]);
      const res = await createGithubIssuesAdapter({ fetchImpl: p.fetchImpl }).resolveIssueLink('o', 'r', 1);
      expect(res.resolved).toBe(false);
      expect(p.calls).toHaveLength(1);
    }
  });

  it('dashboard publisher does not retry a 401 and never logs the token', async () => {
    const p = fakeProvider([{ kind: 'respond', status: 401, body: '{"error":"expired"}' }]);
    const lines: string[] = [];
    const code = await publishCiResult(ciResult(), ciEnv({ CRASHLAB_CI_REPORT_STRICT: 'true' }), {
      fetchImpl: p.fetchImpl,
      log: (l) => lines.push(l),
      sleep: async () => {},
    });
    expect(code).toBe(1);
    expect(p.calls).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('scl_live_secret');
  });
});

function ciResult(): CiRegressionResult {
  return resultFromEnvironment(
    { schema: 1, total: 0, passed: 0, failed: 0, cases: [] },
    { schema: 1, knownFailures: [] },
    { GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'a'.repeat(40), GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '1' },
  );
}

function ciEnv(extra: Record<string, string> = {}) {
  return { CRASHLAB_API_URL: 'https://crashlab.example', CRASHLAB_CI_TOKEN: 'scl_live_secret', ...extra };
}
