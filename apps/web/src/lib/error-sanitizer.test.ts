import { describe, expect, it, vi } from 'vitest';
import {
  REDACTED,
  redactSecrets,
  safeErrorMessage,
  serializeError,
  logGatewayError,
} from './error-sanitizer';
import { errorResponse, errorResponseFromError } from './api-response-utils';

describe('error-sanitizer', () => {
  it('redacts known secret patterns', () => {
    const samples = [
      'token ' + 'ghp_' + 'HfT5hZmrnvs22f4CDPwMsKsf2LiYiD1Q4rfR',
      'Bearer ' + 'eyJhbGciOiJIUzI1NiJ9.' + 'eyJsubI6IjEifQ.' + 'signature',
      'https://default:supersecret@upstash.io',
      'https://abc.upstash.io/6379/' + 'secret-token-value',
      'AKIA' + 'IOSFODNN7EXAMPLE',
      'sk_' + 'live_1234567890abcdefghijklmn',
      'xox' + 'b-123456789012-abcdefghijklmnopqrstuvwx',
      'npm_' + '1234567890abcdefghijklmnopqrstuv',
      'DATABASE_URL=postgres://user:pass@host/db',
      '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END ' + 'PRIVATE KEY-----',
    ];
    for (const sample of samples) {
      const out = redactSecrets(sample);
      expect(out).not.toContain('ghp_' + 'HfT5hZmrnvs22f4CDPwMsKsf2LiYiD1Q4rfR');
      expect(out).not.toContain('supersecret');
      expect(out).not.toContain('secret-' + 'token-value');
      expect(out).not.toContain('AKIA' + 'IOSFODNN7EXAMPLE');
      expect(out).not.toContain('sk_' + 'live_1234567890abcdefghijklmn');
      expect(out).not.toContain('xox' + 'b-123456789012-abcdefghijklmnopqrstuvwx');
      expect(out).not.toContain('npm_' + '1234567890abcdefghijklmnopqrstuv');
      expect(out).not.toContain('user:pass@host');
      expect(out).not.toContain('BEGIN ' + 'PRIVATE KEY');
      expect(out.toLowerCase()).not.toContain('eyjhbGciOiJIUzI1NiJ9'.toLowerCase());
    }
    expect(redactSecrets('hello')).toBe('hello');
  });

  it('preserves useful non-secret messages', () => {
    expect(safeErrorMessage(new Error('Rate limit exceeded for principal user_123'))).toBe(
      'Rate limit exceeded for principal user_123',
    );
    expect(safeErrorMessage(new Error('Invalid cursor: bad value'), 'fallback')).toBe('Invalid cursor: bad value');
    expect(safeErrorMessage(null, 'fallback')).toBe('fallback');
  });

  it('serializes errors with an allowlist and never leaks stack/custom props', () => {
    const err = Object.assign(new Error('boom https://abc.upstash.io/6379/' + 'secret-token-value'), {
      code: 'EFAIL',
      status: 500,
      config: { headers: { Authorization: 'Bearer topsecret' } },
      cause: { password: 'hunter2' },
    });
    const out = serializeError(err);
    expect(out).toMatchObject({ name: 'Error', code: 'EFAIL', status: 500 });
    expect(String(out.message)).toContain('boom');
    expect(String(out.message)).not.toContain('secret-token-value');
    expect('stack' in out).toBe(false);
    expect(JSON.stringify(out)).not.toContain('topsecret');
    expect(JSON.stringify(out)).not.toContain('hunter2');
    expect(JSON.stringify(out)).not.toContain('Authorization');
  });

  it('is idempotent and truncates long messages', () => {
    const msg = 'token=ghp_' + 'HfT5hZmrnvs22f4CDPwMsKsf2LiYiD1Q4rfR';
    const once = redactSecrets(msg);
    expect(redactSecrets(once)).toBe(once);
    const long = 'x'.repeat(2000) + ' ghp_' + 'HfT5hZmrnvs22f4CDPwMsKsf2LiYiD1Q4rfR';
    const out = serializeError(new Error(long));
    expect(String(out.message).length).toBeLessThanOrEqual(500);
    expect(String(out.message)).not.toContain('ghp_' + 'HfT5hZmrnvs22f4CDPwMsKsf2LiYiD1Q4rfR');
  });

  it('sanitizes route error responses', async () => {
    const res = errorResponse('failed https://abc.upstash.io/6379/' + 'secret-token-value', 500);
    const body = await res.json();
    expect(body.error).not.toContain('secret-' + 'token-value');
    expect(body.error).toContain('[REDACTED]');

    const res2 = errorResponseFromError(new Error('bad ghp_' + 'HfT5hZmrnvs22f4CDPwMsKsf2LiYiD1Q4rfR'), 400);
    const body2 = await res2.json();
    expect(body2.error).not.toContain('ghp_' + 'HfT5hZmrnvs22f4CDPwMsKsf2LiYiD1Q4rfR');
  });

  it('logGatewayError redacts secrets and keeps scope', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logGatewayError('[AbuseDetector] Failed', new Error('https://abc.upstash.io/6379/' + 'secret-token-value'));
    expect(spy).toHaveBeenCalled();
    const payload = JSON.stringify(spy.mock.calls[0]);
    expect(payload).toContain('[AbuseDetector] Failed');
    expect(payload).not.toContain('secret-' + 'token-value');
    spy.mockRestore();
  });
});
