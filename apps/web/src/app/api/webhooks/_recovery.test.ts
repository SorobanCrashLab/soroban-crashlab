import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { signWebhookPayload } from '@/lib/webhook-hmac';
import { verifyIncomingWebhookRequest, resetWebhookReplayCacheForTests } from './_recovery';

describe('incoming webhook signature verification', () => {
  const secret = 'test-webhook-secret';

  beforeEach(() => {
    resetWebhookReplayCacheForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-26T12:00:00Z'));
    process.env.CRASHLAB_WEBHOOK_SIGNING_SECRETS = secret;
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.CRASHLAB_WEBHOOK_SIGNING_SECRETS;
  });

  it('rejects unsigned requests', async () => {
    const req = new Request('http://localhost/api/webhooks/recovery', { method: 'POST', body: '{}' });
    const res = await verifyIncomingWebhookRequest(req, '{}');
    expect(res).not.toBeNull();
    expect(res!.status).toBe(401);
    const body = await res!.json();
    expect(body.error ?? body.message ?? JSON.stringify(body)).toMatch(/signature/i);
  });

  it('accepts verified requests', async () => {
    const rawBody = '{"action":"recover"}';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signWebhookPayload(rawBody, secret, timestamp);
    const req = new Request('http://localhost/api/webhooks/recovery', {
      method: 'POST',
      body: rawBody,
      headers: {
        'x-crashlab-signature': signature,
        'x-crashlab-timestamp': timestamp,
      },
    });
    const res = await verifyIncomingWebhookRequest(req, rawBody);
    expect(res).toBeNull();
  });

  it('rejects replays', async () => {
    const rawBody = '{"action":"recover"}';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signWebhookPayload(rawBody, secret, timestamp);
    const makeReq = () => new Request('http://localhost/api/webhooks/recovery', {
      method: 'POST',
      body: rawBody,
      headers: {
        'x-crashlab-signature': signature,
        'x-crashlab-timestamp': timestamp,
      },
    });

    const first = await verifyIncomingWebhookRequest(makeReq(), rawBody);
    expect(first).toBeNull();

    const second = await verifyIncomingWebhookRequest(makeReq(), rawBody);
    expect(second).not.toBeNull();
    expect(second!.status).toBe(409);
  });

  it('rejects invalid signatures', async () => {
    const rawBody = '{"action":"recover"}';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await signWebhookPayload(rawBody, 'wrong-secret', timestamp);
    const req = new Request('http://localhost/api/webhooks/recovery', {
      method: 'POST',
      body: rawBody,
      headers: {
        'x-crashlab-signature': signature,
        'x-crashlab-timestamp': timestamp,
      },
    });
    const res = await verifyIncomingWebhookRequest(req, rawBody);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(401);
  });
});
