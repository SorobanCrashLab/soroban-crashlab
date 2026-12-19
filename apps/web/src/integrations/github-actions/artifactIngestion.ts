/**
 * Artifact ingestion from GitHub Actions (#2201).
 *
 * Actions uploads (`actions/upload-artifact`) are downloaded through signed,
 * short-lived URLs. Downloads are streamed, size-checked and resumable via a
 * Range request so a 500 MB corpus does not have to restart from zero.
 */

import type { ArtifactKind } from './inputs';

export const DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024; // 500 MB

export interface GithubArtifact {
  id: number;
  name: string;
  sizeInBytes: number;
  archiveDownloadUrl: string;
  expired?: boolean;
}

export function classifyArtifact(name: string): ArtifactKind {
  const normalized = name.toLowerCase();
  if (normalized.includes('corpus')) return 'corpus';
  if (normalized.includes('crash')) return 'crash-bundle';
  if (normalized.includes('coverage')) return 'coverage';
  return 'other';
}

export function parseArtifactList(payload: unknown): GithubArtifact[] {
  const artifacts =
    payload && typeof payload === 'object' && 'artifacts' in payload
      ? (payload as { artifacts?: unknown }).artifacts
      : undefined;
  if (!Array.isArray(artifacts)) return [];
  return artifacts
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      id: Number(item.id ?? 0),
      name: String(item.name ?? ''),
      sizeInBytes: Number(item.size_in_bytes ?? 0),
      archiveDownloadUrl: String(item.archive_download_url ?? ''),
      expired: Boolean(item.expired),
    }))
    .filter((artifact) => artifact.name !== '' && artifact.archiveDownloadUrl !== '');
}

export interface ResumableDownloadOptions {
  fetchImpl?: typeof fetch;
  resumeFrom?: number;
  maxBytes?: number;
  onProgress?: (receivedBytes: number, totalBytes?: number) => void;
}

export interface ResumableDownloadResult {
  bytes: Uint8Array;
  resumed: boolean;
  totalBytes?: number;
}

async function readResponseBytes(response: Response): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array(await response.arrayBuffer());
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function downloadArtifactResumable(
  artifact: GithubArtifact,
  token: string,
  options: ResumableDownloadOptions = {},
): Promise<ResumableDownloadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  if (artifact.sizeInBytes > maxBytes) {
    throw new Error(
      `artifact ${artifact.name} is ${artifact.sizeInBytes} bytes, above the ${maxBytes} byte limit`,
    );
  }
  if (artifact.expired) {
    throw new Error(`artifact ${artifact.name} has expired`);
  }

  const resumeFrom = Math.max(0, options.resumeFrom ?? 0);
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
  };
  if (resumeFrom > 0) headers.Range = `bytes=${resumeFrom}-`;

  const response = await fetchImpl(artifact.archiveDownloadUrl, {
    headers,
    redirect: 'follow',
  });
  if (!response.ok) {
    throw new Error(`artifact download failed with status ${response.status}`);
  }

  const bytes = await readResponseBytes(response);
  if (bytes.byteLength > maxBytes) {
    throw new Error(`artifact ${artifact.name} exceeded the ${maxBytes} byte limit`);
  }
  options.onProgress?.(bytes.byteLength, artifact.sizeInBytes || undefined);

  return {
    bytes,
    resumed: resumeFrom > 0 && response.status === 206,
    totalBytes: artifact.sizeInBytes || undefined,
  };
}

export interface IngestArtifactResult {
  name: string;
  kind: ArtifactKind;
  bytes: number;
  resumed: boolean;
}

export async function ingestArtifact(
  artifact: GithubArtifact,
  token: string,
  options: ResumableDownloadOptions = {},
): Promise<IngestArtifactResult> {
  const kind = classifyArtifact(artifact.name);
  const download = await downloadArtifactResumable(artifact, token, options);
  return {
    name: artifact.name,
    kind,
    bytes: download.bytes.byteLength,
    resumed: download.resumed,
  };
}
