import { describe, it, expect, vi } from 'vitest';
import {
  dispatchWorkflowSchema,
  normalizeActionInputs,
  parseRepository,
  serializeActionOutputs,
  toActionOutputs,
} from './inputs';
import { createWorkflowDispatchClient } from './dispatchClient';
import {
  buildCheckRunPayload,
  createChecksClient,
  mapRunStatusToCheck,
} from './checkReporter';
import {
  MAX_ANNOTATIONS_PER_REQUEST,
  buildAnnotationCheckRuns,
  chunkAnnotations,
  toCheckAnnotation,
} from './annotationCreator';
import {
  classifyArtifact,
  downloadArtifactResumable,
  ingestArtifact,
  parseArtifactList,
  type GithubArtifact,
} from './artifactIngestion';
import {
  BADGE_CACHE_CONTROL,
  badgeResponseHeaders,
  escapeXml,
  normalizeBadgeStatus,
  renderStatusBadge,
} from './badgeGenerator';
import { GET as badgeRoute } from '@/app/api/integrations/github-actions/badge/route';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GitHub Actions inputs', () => {
  it('parses valid repositories and rejects malformed ones', () => {
    expect(parseRepository('acme/contracts')).toEqual({ owner: 'acme', repo: 'contracts' });
    expect(parseRepository('acme')).toBeNull();
    expect(parseRepository('acme/contracts/extra')).toBeNull();
    expect(parseRepository(null)).toBeNull();
    expect(parseRepository('bad repo/name')).toBeNull();
  });

  it('applies dispatch defaults and validates the body', () => {
    const parsed = dispatchWorkflowSchema.parse({ repository: 'acme/contracts', campaign: 'pr-validation' });
    expect(parsed.workflowId).toBe('fuzz.yml');
    expect(parsed.ref).toBe('main');
    expect(parsed.inputs).toEqual({});
    expect(() => dispatchWorkflowSchema.parse({ repository: 'nope', campaign: 'x' })).toThrow();
  });

  it('normalises runner inputs and reports missing fields', () => {
    const ok = normalizeActionInputs({
      INPUT_CAMPAIGN: 'pr-validation',
      INPUT_API_TOKEN: 'token',
      INPUT_CRASHLAB_URL: 'https://crashlab.example/',
      INPUT_TARGET: 'contracts/**/*.rs',
    });
    expect(ok).toEqual({
      ok: true,
      inputs: {
        campaign: 'pr-validation',
        apiToken: 'token',
        crashlabUrl: 'https://crashlab.example',
        target: 'contracts/**/*.rs',
        artifact: undefined,
      },
    });

    const bad = normalizeActionInputs({ INPUT_CRASHLAB_URL: 'not-a-url' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toEqual({
        campaign: 'campaign is required',
        apiToken: 'api-token is required',
        crashlabUrl: 'crashlab-url must be an absolute http(s) URL',
      });
    }

    const defaults = normalizeActionInputs({ INPUT_CAMPAIGN: 'c', INPUT_API_TOKEN: 't' });
    expect(defaults.ok).toBe(true);
    if (defaults.ok) expect(defaults.inputs.crashlabUrl).toBe('https://crashlab.dev');
  });

  it('serialises action outputs', () => {
    const outputs = toActionOutputs({ runId: 'run-1', dashboardUrl: 'https://x/y', crashCount: 3 });
    expect(outputs).toEqual({ run_id: 'run-1', dashboard_url: 'https://x/y', crash_count: '3' });
    expect(serializeActionOutputs(outputs)).toBe(
      'run_id=run-1\ndashboard_url=https://x/y\ncrash_count=3\n',
    );
  });
});

describe('GitHub workflow dispatch client', () => {
  it('posts a dispatch request with validated inputs', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const client = createWorkflowDispatchClient({ fetchImpl });

    const result = await client.dispatch('token-1', {
      repository: 'acme/contracts',
      workflowId: 'fuzz.yml',
      ref: 'main',
      campaign: 'pr-validation',
      target: 'contracts/**/*.rs',
      inputs: { artifact: 'corpus' },
    });

    expect(result).toEqual({
      dispatched: true,
      owner: 'acme',
      repo: 'contracts',
      workflowId: 'fuzz.yml',
      ref: 'main',
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      'https://api.github.com/repos/acme/contracts/actions/workflows/fuzz.yml/dispatches',
    );
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer token-1');
    expect(JSON.parse(init.body)).toEqual({
      ref: 'main',
      inputs: { artifact: 'corpus', campaign: 'pr-validation', target: 'contracts/**/*.rs' },
    });
  });

  it('throws the GitHub error message on failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ message: 'Not Found' }, 404));
    const client = createWorkflowDispatchClient({ fetchImpl });
    await expect(
      client.dispatch('t', {
        repository: 'acme/contracts',
        workflowId: 'fuzz.yml',
        ref: 'main',
        campaign: 'c',
        inputs: {},
      }),
    ).rejects.toThrow('Not Found');
  });

  it('rejects a malformed repository before making a request', async () => {
    const fetchImpl = vi.fn();
    const client = createWorkflowDispatchClient({ fetchImpl });
    await expect(
      client.dispatch('t', {
        repository: 'bad',
        workflowId: 'fuzz.yml',
        ref: 'main',
        campaign: 'c',
        inputs: {},
      }),
    ).rejects.toThrow('owner/repository');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('GitHub Checks reporting', () => {
  it('maps every run status to a check status/conclusion', () => {
    expect(mapRunStatusToCheck('queued')).toEqual({ status: 'queued' });
    expect(mapRunStatusToCheck('running')).toEqual({ status: 'in_progress' });
    expect(mapRunStatusToCheck('passed')).toEqual({ status: 'completed', conclusion: 'success' });
    expect(mapRunStatusToCheck('failed')).toEqual({ status: 'completed', conclusion: 'failure' });
    expect(mapRunStatusToCheck('cancelled')).toEqual({ status: 'completed', conclusion: 'cancelled' });
    expect(mapRunStatusToCheck('error')).toEqual({ status: 'completed', conclusion: 'action_required' });
  });

  it('builds a payload with optional output fields', () => {
    const payload = buildCheckRunPayload({
      name: 'CrashLab · pr-validation',
      headSha: 'a'.repeat(40),
      status: 'failed',
      title: '3 crashes',
      summary: 'new signatures',
      text: 'details',
      detailsUrl: 'https://crashlab.dev/runs/1',
      externalId: 'run-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:05:00.000Z',
    });
    expect(payload).toMatchObject({
      conclusion: 'failure',
      details_url: 'https://crashlab.dev/runs/1',
      external_id: 'run-1',
      output: { title: '3 crashes', summary: 'new signatures', text: 'details' },
    });
  });

  it('creates and updates check runs through the API', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 11, html_url: 'https://github.com/check/11' }, 201))
      .mockResolvedValueOnce(jsonResponse({ id: 11 }, 200));
    const client = createChecksClient({ fetchImpl });
    const payload = buildCheckRunPayload({ name: 'c', headSha: 'a'.repeat(40), status: 'running' });

    const created = await client.createCheckRun('t', 'acme', 'contracts', payload);
    expect(created).toEqual({ id: 11, htmlUrl: 'https://github.com/check/11' });
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://api.github.com/repos/acme/contracts/check-runs',
    );

    const updated = await client.updateCheckRun('t', 'acme', 'contracts', 11, payload);
    expect(updated.id).toBe(11);
    expect(fetchImpl.mock.calls[1][0]).toBe(
      'https://api.github.com/repos/acme/contracts/check-runs/11',
    );
    expect(fetchImpl.mock.calls[1][1].method).toBe('PATCH');
  });

  it('surfaces Checks API errors', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ message: 'Resource not accessible' }, 403));
    const client = createChecksClient({ fetchImpl });
    await expect(
      client.createCheckRun('t', 'acme', 'contracts', {
        name: 'c',
        head_sha: 'a'.repeat(40),
        status: 'queued',
        output: { title: 't', summary: 's' },
      }),
    ).rejects.toThrow('Resource not accessible');
  });
});

describe('PR annotations', () => {
  it('normalises paths, lines and severity', () => {
    const annotation = toCheckAnnotation({
      file: '/contracts/src/lib.rs',
      startLine: 0,
      endLine: 0,
      message: 'panic',
      crashType: 'panic',
      signature: 'sig-1',
      gasUsed: 42,
      severity: 'critical',
      runUrl: 'https://crashlab.dev/runs/1',
    });
    expect(annotation).toMatchObject({
      path: 'contracts/src/lib.rs',
      start_line: 1,
      end_line: 1,
      annotation_level: 'failure',
      title: 'CrashLab: panic',
    });
    expect(annotation.raw_details).toContain('signature: sig-1');
    expect(annotation.raw_details).toContain('gas: 42');
    expect(() => toCheckAnnotation({ file: '  ', startLine: 1, message: 'x' })).toThrow();
    expect(
      toCheckAnnotation({ file: 'a.rs', startLine: 2, endLine: 1, message: 'x', severity: 'low' })
        .end_line,
    ).toBe(2);
  });

  it('chunks annotations at the GitHub limit', () => {
    const annotations = Array.from({ length: 120 }, (_, index) => ({
      path: `src/file-${index}.rs`,
      start_line: 1,
      end_line: 1,
      annotation_level: 'notice' as const,
      message: `crash ${index}`,
    }));
    const chunks = chunkAnnotations(annotations);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toHaveLength(MAX_ANNOTATIONS_PER_REQUEST);
    expect(chunks[2]).toHaveLength(20);
    expect(() => chunkAnnotations(annotations, 0)).toThrow();
  });

  it('builds one check run per chunk with an aggregate conclusion', () => {
    const crashes = Array.from({ length: 55 }, (_, index) => ({
      file: `src/file-${index}.rs`,
      startLine: index + 1,
      message: `crash ${index}`,
      severity: index === 0 ? ('high' as const) : ('low' as const),
    }));
    const runs = buildAnnotationCheckRuns({
      name: 'CrashLab crashes',
      headSha: 'b'.repeat(40),
      annotations: crashes,
    });
    expect(runs).toHaveLength(2);
    expect(runs[0].name).toBe('CrashLab crashes (1/2)');
    expect(runs[0].output.annotations).toHaveLength(50);
    expect(runs[1].output.annotations).toHaveLength(5);
    expect(runs[0].conclusion).toBe('failure');

    const notices = buildAnnotationCheckRuns({
      name: 'CrashLab crashes',
      headSha: 'b'.repeat(40),
      annotations: [{ file: 'a.rs', startLine: 1, message: 'low', severity: 'info' }],
    });
    expect(notices).toHaveLength(1);
    expect(notices[0].name).toBe('CrashLab crashes');
    expect(notices[0].conclusion).toBe('neutral');
  });
});

describe('artifact ingestion', () => {
  const artifact: GithubArtifact = {
    id: 1,
    name: 'fuzz-corpus.zip',
    sizeInBytes: 4,
    archiveDownloadUrl: 'https://api.github.com/artifacts/1/zip',
  };

  it('classifies artifact names', () => {
    expect(classifyArtifact('fuzz-corpus.zip')).toBe('corpus');
    expect(classifyArtifact('crash-bundles.zip')).toBe('crash-bundle');
    expect(classifyArtifact('coverage.json')).toBe('coverage');
    expect(classifyArtifact('random.bin')).toBe('other');
  });

  it('parses the Actions artifact list response', () => {
    expect(
      parseArtifactList({
        artifacts: [
          { id: 1, name: 'corpus.zip', size_in_bytes: 10, archive_download_url: 'https://x/1', expired: false },
          { id: 2, name: '', size_in_bytes: 0, archive_download_url: '' },
        ],
      }),
    ).toEqual([
      { id: 1, name: 'corpus.zip', sizeInBytes: 10, archiveDownloadUrl: 'https://x/1', expired: false },
    ]);
    expect(parseArtifactList({})).toEqual([]);
  });

  it('downloads with a Range header and reports resumed status', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([4, 5]), {
        status: 206,
        headers: { 'content-type': 'application/zip' },
      }),
    );
    const onProgress = vi.fn();
    const result = await downloadArtifactResumable(artifact, 'token', {
      fetchImpl,
      resumeFrom: 2,
      onProgress,
    });
    expect(Array.from(result.bytes)).toEqual([4, 5]);
    expect(result.resumed).toBe(true);
    expect(onProgress).toHaveBeenCalledWith(2, 4);
    expect(fetchImpl.mock.calls[0][1].headers.Range).toBe('bytes=2-');
  });

  it('rejects oversized, expired and failed downloads', async () => {
    await expect(
      downloadArtifactResumable({ ...artifact, sizeInBytes: 10 }, 't', { maxBytes: 5 }),
    ).rejects.toThrow('above the 5 byte limit');
    await expect(
      downloadArtifactResumable({ ...artifact, expired: true }, 't'),
    ).rejects.toThrow('expired');
    await expect(
      downloadArtifactResumable(artifact, 't', {
        fetchImpl: vi.fn().mockResolvedValue(new Response('nope', { status: 500 })),
      }),
    ).rejects.toThrow('status 500');
  });

  it('returns a classified ingestion summary', async () => {
    const result = await ingestArtifact(artifact, 't', {
      fetchImpl: vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3, 4]))),
    });
    expect(result).toEqual({ name: 'fuzz-corpus.zip', kind: 'corpus', bytes: 4, resumed: false });
  });
});

describe('status badge', () => {
  it('escapes XML and normalises statuses', () => {
    expect(escapeXml('<script>&"\'').length).toBeGreaterThan(10);
    expect(normalizeBadgeStatus('PASSED')).toBe('passing');
    expect(normalizeBadgeStatus('failure')).toBe('failing');
    expect(normalizeBadgeStatus('in_progress')).toBe('running');
    expect(normalizeBadgeStatus('what')).toBe('unknown');
    expect(normalizeBadgeStatus(null)).toBe('unknown');
  });

  it('renders a valid, escaped SVG with crash rate', () => {
    const svg = renderStatusBadge({ label: '<x>', status: 'failing', crashRate: 0.125 });
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
    expect(svg).toContain('&lt;x&gt;');
    expect(svg).toContain('failing · 12.5%');
    expect(svg).not.toContain('<x>');
  });

  it('serves the SVG route with cache headers', async () => {
    const response = await badgeRoute(
      new Request('https://crashlab.dev/api/integrations/github-actions/badge?status=passing&crashRate=0.02'),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/svg+xml');
    expect(response.headers.get('cache-control')).toBe(BADGE_CACHE_CONTROL);
    expect(await response.text()).toContain('passing · 2.0%');

    const bad = await badgeRoute(
      new Request('https://crashlab.dev/api/integrations/github-actions/badge?status=nope&crashRate=abc'),
    );
    expect(await bad.text()).toContain('unknown');

    expect(badgeResponseHeaders()['Content-Type']).toContain('image/svg+xml');
  });
});
