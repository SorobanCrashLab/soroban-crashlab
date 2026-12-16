import { assignRole } from '@/lib/storage/role-store';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from './route';

describe('GET /api/runs', () => {
  beforeEach(async () => {
  await assignRole({ identityType: 'anonymous', identityValue: 'anonymous', role: 'maintainer' });
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  function makeRequest(queryString: string = ''): NextRequest {
    const url = queryString
      ? `http://localhost/api/runs?${queryString}`
      : 'http://localhost/api/runs';
    return new NextRequest(url, { method: 'GET' });
  }

  /** Successful routes reply with the `{ data, total? }` envelope from `successResponse`. */
  async function readEnvelope(
    response: Response,
  ): Promise<{ data: { runs?: unknown }; total?: number }> {
    return (await response.json()) as { data: { runs?: unknown }; total?: number };
  }

  it('returns mock data when backend is not configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_API_URL', '');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOCK_DATA', 'true');

    const request = makeRequest();
    const response = await GET(request);

    expect(response.status).toBe(200);
    const json = await readEnvelope(response);
    expect(json.data).toHaveProperty('runs');
    expect(Array.isArray(json.data.runs)).toBe(true);
    expect(json).toHaveProperty('total');
  });

  it('returns mock data when mock data is explicitly enabled', async () => {
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOCK_DATA', 'true');
    const request = makeRequest();
    const response = await GET(request);

    expect(response.status).toBe(200);
    const json = await readEnvelope(response);
    expect(Array.isArray(json.data.runs)).toBe(true);
    expect(json.total as number).toBeGreaterThan(0);
  });

  it('returns error when mock data is disabled and no backend configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_API_URL', '');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOCK_DATA', 'false');

    const request = makeRequest();
    const response = await GET(request);

    expect(response.status).toBe(503);
    const json = await response.json() as Record<string, unknown>;
    expect(json).toHaveProperty('error');
  });

  it('passes query parameters to backend', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ runs: [], total: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      }),
    );

    vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://api.example.com');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOCK_DATA', 'false');

    const request = makeRequest('limit=10&offset=0');
    const response = await GET(request);

    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('?limit=10&offset=0'),
      expect.any(Object),
    );

    fetchSpy.mockRestore();
  });

  it('returns 503 when backend is unavailable', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockRejectedValue(
      new Error('Connection failed'),
    );

    vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://api.example.com');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOCK_DATA', 'false');

    const request = makeRequest();
    const response = await GET(request);

    expect(response.status).toBe(503);
    const json = await response.json() as Record<string, unknown>;
    expect(json).toHaveProperty('error', 'Backend unavailable');

    fetchSpy.mockRestore();
  });

  it('falls back to mock data when backend returns non-ok status', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
      }),
    );

    vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://api.example.com');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_MOCK_DATA', 'true');

    const request = makeRequest();
    const response = await GET(request);

    expect(response.status).toBe(200);
    const json = await readEnvelope(response);
    expect(Array.isArray(json.data.runs)).toBe(true);
  });
});
