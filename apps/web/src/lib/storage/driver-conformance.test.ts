import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deleteArtifact, getArtifact, putArtifact } from '@/lib/artifact-store';
import {
  deleteArtifactById,
  getArtifactById,
  saveArtifact,
} from '@/lib/artifact-fs-adapter';
import { newTenantId, systemTenantScope } from '@/lib/tenancy/tenant-scope';
import type { Artifact } from '@/app/types';
import { buildMockRuns } from '@/app/mockRuns';
import {
  createApiToken,
  listApiTokens,
  resetApiTokenStore,
  revokeApiToken,
} from './api-token-store';
import {
  runDriverConformanceSuite,
  type DriverConformanceCase,
  type DriverConformanceHarness,
} from './driver-conformance';
import { readS3Config } from './env-config';
import { InMemoryStorageDriver } from './in-memory-driver';
import { InMemoryRunDriver } from './in-memory-run-driver';
import { KVRunDriver, type RedisClient } from './kv-run-driver';
import {
  InMemoryRecordDriver,
  RedisRecordDriver,
  type RecordDriver,
  type RecordRedisClient,
} from './record-driver';
import { S3StorageDriver } from './s3-driver';
import { sha256Hex, signRequest, toAmzDate, uriEncode } from './sigv4';

const S3_CONFIG = {
  endpoint: 'https://s3.us-east-1.amazonaws.com',
  region: 'us-east-1',
  bucket: 'crashlab-artifacts',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'top-secret-value' },
};

function encodeValue(bytes: Uint8Array): string {
  return `${Buffer.from(bytes).toString('base64')}.bin`;
}

function decodeValue(value: string | null | undefined): Uint8Array | null {
  if (value == null) return null;
  return new Uint8Array(Buffer.from(value.replace(/\.bin$/, ''), 'base64'));
}

function makeArtifact(key: string, bytes: Uint8Array): Artifact {
  return {
    id: key,
    name: encodeValue(bytes),
    type: 'bundle',
    size: bytes.byteLength,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

interface MockObjectStore {
  fetchImpl: typeof fetch;
}

function createMockObjectStore(): MockObjectStore {
  const objects = new Map<string, Uint8Array>();

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));

    if (method === 'PUT') {
      const body = init?.body;
      const bytes =
        body === undefined || body === null
          ? new Uint8Array()
          : new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key, bytes);
      return new Response(null, { status: 200 });
    }
    if (method === 'GET') {
      const bytes = objects.get(key);
      if (bytes === undefined) return new Response(null, { status: 404 });
      return new Response(Buffer.from(bytes), { status: 200 });
    }
    if (method === 'HEAD') {
      return new Response(null, { status: objects.has(key) ? 200 : 404 });
    }
    if (method === 'DELETE') {
      const existed = objects.delete(key);
      return new Response(null, { status: existed || objects.size >= 0 ? 204 : 404 });
    }
    return new Response(null, { status: 405 });
  }) as typeof fetch;

  return { fetchImpl };
}

function createBlobTicketHarness(): DriverConformanceHarness {
  const driver = new InMemoryStorageDriver();
  const objects = new Map<string, Uint8Array>();

  return {
    id: 'artifact-memory',
    name: driver.name,
    async put(key, bytes) {
      await driver.createUploadTicket(key, { sizeBytes: bytes.byteLength });
      objects.set(key, bytes.slice());
    },
    async get(key) {
      if (!(await driver.exists(key))) return null;
      await driver.createDownloadTicket(key);
      return objects.get(key)?.slice() ?? null;
    },
    async delete(key) {
      const existed = await driver.exists(key);
      await driver.delete(key);
      objects.delete(key);
      return existed;
    },
  };
}

function createArtifactStoreHarness(): DriverConformanceHarness {
  const scope = systemTenantScope(newTenantId('org'), newTenantId('prj'));
  const ids = new Map<string, string>();
  const created = new Set<string>();

  return {
    id: 'artifact-store-memory',
    name: 'artifact-store',
    async put(key, bytes) {
      const existing = ids.get(key);
      if (existing) {
        deleteArtifact(scope, existing);
        created.delete(existing);
      }
      const artifact = putArtifact(scope, { name: key, buffer: Buffer.from(bytes) });
      ids.set(key, artifact.id);
      created.add(artifact.id);
    },
    async get(key) {
      const id = ids.get(key);
      if (!id) return null;
      const artifact = getArtifact(scope, id);
      return artifact ? new Uint8Array(artifact.buffer) : null;
    },
    async delete(key) {
      const id = ids.get(key);
      if (!id || !getArtifact(scope, id)) return false;
      deleteArtifact(scope, id);
      created.delete(id);
      ids.delete(key);
      return true;
    },
    async cleanup() {
      for (const id of created) deleteArtifact(scope, id);
      created.clear();
      ids.clear();
    },
  };
}

function createS3Harness(
  driver: S3StorageDriver,
  fetchImpl: typeof fetch,
  id: string,
  name: string,
  cleanup?: () => Promise<void>,
): DriverConformanceHarness {
  return {
    id,
    name,
    async put(key, bytes) {
      const ticket = await driver.createUploadTicket(key, { sizeBytes: bytes.byteLength });
      if (ticket.kind !== 'single') throw new Error(`unexpected ticket kind ${ticket.kind}`);
      const response = await fetchImpl(ticket.url, {
        method: 'PUT',
        body: Buffer.from(bytes),
      });
      if (!response.ok) throw new Error(`PUT failed with status ${response.status}`);
    },
    async get(key) {
      const ticket = await driver.createDownloadTicket(key);
      const response = await fetchImpl(ticket.url, { method: 'GET' });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`GET failed with status ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
    async delete(key) {
      const existed = await driver.exists(key);
      await driver.delete(key);
      return existed;
    },
    cleanup,
  };
}

function createMockedS3Harness(): DriverConformanceHarness {
  const { fetchImpl } = createMockObjectStore();
  const driver = new S3StorageDriver({ config: S3_CONFIG, fetchImpl });
  return createS3Harness(driver, fetchImpl, 'artifact-s3', 's3 (mocked)');
}

interface RedisLike {
  command(...args: Array<string | Uint8Array>): Promise<unknown>;
  close(): Promise<void>;
}

function parseReply(buffer: Buffer, offset: number): { value: unknown; next: number } | null {
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const type = String.fromCharCode(buffer[offset]);
  const line = buffer.toString('utf8', offset + 1, lineEnd);

  if (type === '+') return { value: line, next: lineEnd + 2 };
  if (type === '-') return { value: new Error(line), next: lineEnd + 2 };
  if (type === ':') return { value: Number(line), next: lineEnd + 2 };
  if (type === '$') {
    const length = Number(line);
    if (length === -1) return { value: null, next: lineEnd + 2 };
    const start = lineEnd + 2;
    if (buffer.length < start + length + 2) return null;
    return {
      value: Buffer.from(buffer.subarray(start, start + length)),
      next: start + length + 2,
    };
  }
  if (type === '*') {
    const count = Number(line);
    const values: unknown[] = [];
    let cursor = lineEnd + 2;
    for (let index = 0; index < count; index += 1) {
      const parsed = parseReply(buffer, cursor);
      if (!parsed) return null;
      values.push(parsed.value);
      cursor = parsed.next;
    }
    return { value: values, next: cursor };
  }
  throw new Error(`unexpected RESP type ${type}`);
}

class RedisConnection implements RedisLike {
  private socket?: Socket;
  private buffered = Buffer.alloc(0);
  private readonly pending: Array<{
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly password?: string,
    private readonly database?: number,
  ) {}

  static fromUrl(url: string): RedisConnection {
    const parsed = new URL(url);
    if (parsed.protocol !== 'redis:') throw new Error(`unsupported protocol ${parsed.protocol}`);
    const database = parsed.pathname.replace(/^\//, '');
    return new RedisConnection(
      parsed.hostname,
      parsed.port ? Number(parsed.port) : 6379,
      parsed.password || undefined,
      database ? Number(database) : undefined,
    );
  }

  async connect(): Promise<void> {
    const socket = createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setNoDelay(true);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        socket.off('connect', onConnect);
        reject(error);
      };
      const onConnect = (): void => {
        socket.off('error', onError);
        resolve();
      };
      socket.once('error', onError);
      socket.once('connect', onConnect);
    });
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error: Error) => this.fail(error));
    socket.on('close', () => this.fail(new Error('redis connection closed')));
    if (this.password !== undefined) await this.command('AUTH', this.password);
    if (this.database !== undefined && this.database !== 0) {
      await this.command('SELECT', String(this.database));
    }
  }

  async command(...args: Array<string | Uint8Array>): Promise<unknown> {
    if (!this.socket) throw new Error('redis connection is not open');
    const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
    for (const arg of args) {
      const bytes = Buffer.from(arg);
      parts.push(Buffer.from(`$${bytes.byteLength}\r\n`, 'utf8'), bytes, Buffer.from('\r\n'));
    }
    this.socket.write(Buffer.concat(parts));
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
    });
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    for (const waiter of this.pending.splice(0)) waiter.reject(new Error('redis closed'));
    if (!socket) return;
    await new Promise<void>((resolve) => socket.end(() => resolve()));
    socket.destroy();
  }

  private onData(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    for (;;) {
      const parsed = parseReply(this.buffered, 0);
      if (!parsed) return;
      this.buffered = this.buffered.subarray(parsed.next);
      const waiter = this.pending.shift();
      if (!waiter) return;
      if (parsed.value instanceof Error) waiter.reject(parsed.value);
      else waiter.resolve(parsed.value);
    }
  }

  private fail(error: Error): void {
    const socket = this.socket;
    this.socket = undefined;
    for (const waiter of this.pending.splice(0)) waiter.reject(error);
    socket?.destroy();
  }
}

class MemoryRedisConnection implements RedisLike {
  private readonly values = new Map<string, Uint8Array>();

  async command(...args: Array<string | Uint8Array>): Promise<unknown> {
    const [rawCommand, ...rawArgs] = args;
    const command = String(rawCommand).toUpperCase();
    const argsAsStrings = rawArgs.map((arg) => String(arg));
    if (command === 'SET') {
      this.values.set(argsAsStrings[0], Buffer.from(rawArgs[1]));
      return 'OK';
    }
    if (command === 'GET') {
      const value = this.values.get(argsAsStrings[0]);
      return value ? Buffer.from(value) : null;
    }
    if (command === 'EXISTS') return this.values.has(argsAsStrings[0]) ? 1 : 0;
    if (command === 'DEL') {
      let deleted = 0;
      for (const key of argsAsStrings) {
        if (this.values.delete(key)) deleted += 1;
      }
      return deleted;
    }
    if (command === 'AUTH' || command === 'SELECT') return 'OK';
    return null;
  }

  async close(): Promise<void> {}
}

const redisUrl = process.env.CRASHLAB_REDIS_URL ?? process.env.REDIS_URL;

async function createRedisHarness(): Promise<DriverConformanceHarness> {
  const connection: RedisLike = redisUrl
    ? RedisConnection.fromUrl(redisUrl)
    : new MemoryRedisConnection();
  if (connection instanceof RedisConnection) await connection.connect();
  const prefix = `crashlab-shared-conformance-${process.pid}-${Date.now().toString(36)}-`;
  const key = (id: string): string => `${prefix}${id}`;

  return {
    id: 'artifact-redis-kv',
    name: redisUrl ? 'redis-kv' : 'redis-kv (local fake)',
    async put(id, bytes) {
      await connection.command('SET', key(id), bytes);
    },
    async get(id) {
      const value = await connection.command('GET', key(id));
      if (value === null || value === undefined) return null;
      return new Uint8Array(value instanceof Uint8Array ? value : Buffer.from(String(value)));
    },
    async delete(id) {
      const existed = (await connection.command('EXISTS', key(id))) === 1;
      await connection.command('DEL', key(id));
      return existed;
    },
    async cleanup() {
      await connection.close();
    },
  };
}

async function createRepositoryHarness(): Promise<DriverConformanceHarness> {
  const previous = process.env.CRASHLAB_ARTIFACT_DIR;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crashlab-conformance-'));
  process.env.CRASHLAB_ARTIFACT_DIR = directory;
  const fileId = (key: string): string => createHash('sha256').update(key).digest('hex');

  return {
    id: 'artifact-repository-filesystem',
    name: 'filesystem-repository',
    async put(key, bytes) {
      await saveArtifact(fileId(key), Buffer.from(bytes));
    },
    async get(key) {
      const artifact = await getArtifactById(fileId(key));
      return artifact ? new Uint8Array(artifact.buffer) : null;
    },
    async delete(key) {
      return deleteArtifactById(fileId(key));
    },
    async cleanup() {
      if (previous === undefined) delete process.env.CRASHLAB_ARTIFACT_DIR;
      else process.env.CRASHLAB_ARTIFACT_DIR = previous;
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

function createRunHarness(
  driver: InMemoryRunDriver | KVRunDriver,
  id: string,
  name: string,
): DriverConformanceHarness {
  let runId: string | undefined;

  const resolveRunId = async (): Promise<string> => {
    if (!runId) {
      const runs = await driver.listRuns();
      runId = runs.runs[0]?.id ?? `conformance-run-${driver.name}`;
    }
    return runId;
  };

  const get = async (key: string): Promise<Uint8Array | null> => {
    const stored = await driver.getArtifact(key);
    return stored ? decodeValue(stored.metadata.name) : null;
  };

  return {
    id,
    name,
    async put(key, bytes) {
      await driver.putArtifact(await resolveRunId(), makeArtifact(key, bytes), bytes);
    },
    get,
    async delete(key) {
      if (!(await get(key))) return false;
      await driver.deleteRun(await resolveRunId());
      return true;
    },
    async cleanup() {
      if (runId) await driver.deleteRun(runId).catch(() => false);
    },
  };
}

function createFakeRecordRedis(): RecordRedisClient {
  const values = new Map<string, { value: string; expiresAt?: number }>();

  return {
    async get(key) {
      const record = values.get(key);
      if (record?.expiresAt !== undefined && record.expiresAt <= Date.now()) {
        values.delete(key);
        return null;
      }
      return record?.value ?? null;
    },
    async set(key, value, options) {
      if (options?.xx && !values.has(key)) return null;
      values.set(key, {
        value,
        ...(options?.ex ? { expiresAt: Date.now() + options.ex * 1000 } : {}),
      });
      return 'OK';
    },
    async eval(_script, keys, args) {
      const current = values.get(keys[0]);
      if (!current || current.value !== args[0]) return 0;
      values.set(keys[0], { value: args[1] });
      return 1;
    },
    async del(key) {
      return values.delete(key) ? 1 : 0;
    },
    async sadd() {
      return 1;
    },
    async srem() {
      return 1;
    },
    async smembers() {
      return [];
    },
    async rpush() {
      return 1;
    },
    async lrange() {
      return [];
    },
    async llen() {
      return 0;
    },
    async ltrim() {
      return 'OK';
    },
  };
}

function createRecordHarness(
  driver: RecordDriver,
  id: string,
  name: string,
): DriverConformanceHarness {
  return {
    id,
    name,
    async put(key, bytes, ttlSeconds) {
      await driver.putRecord(key, encodeValue(bytes), ttlSeconds);
    },
    async get(key) {
      return decodeValue(await driver.getRecord(key));
    },
    async delete(key) {
      return driver.deleteRecord(key);
    },
  };
}

function createFakeRunRedis(): RedisClient {
  const values = new Map<string, string>();
  const sets = new Map<string, Set<string>>();

  return {
    async get(key) {
      return values.get(key) ?? null;
    },
    async set(key, value) {
      values.set(key, value);
      return 'OK';
    },
    async del(...keys) {
      let deleted = 0;
      for (const key of keys) {
        if (values.delete(key)) deleted += 1;
      }
      return deleted;
    },
    async sadd(key, ...members) {
      const set = sets.get(key) ?? new Set<string>();
      members.forEach((member) => set.add(member));
      sets.set(key, set);
      return members.length;
    },
    async srem(key, ...members) {
      const set = sets.get(key);
      if (!set) return 0;
      let removed = 0;
      members.forEach((member) => {
        if (set.delete(member)) removed += 1;
      });
      return removed;
    },
    async smembers(key) {
      return [...(sets.get(key) ?? [])];
    },
  };
}

function createTokenHarness(): DriverConformanceHarness {
  const ids = new Map<string, string>();

  return {
    id: 'token-memory',
    name: 'in-memory-api-tokens',
    async put(key, bytes) {
      const existing = ids.get(key);
      if (existing) revokeApiToken(existing);
      const { token } = createApiToken({
        name: encodeValue(bytes),
        scopes: ['runs:read'],
      });
      ids.set(key, token.id);
    },
    async get(key) {
      const id = ids.get(key);
      if (!id) return null;
      const token = listApiTokens().find((entry) => entry.id === id);
      if (!token || token.revokedAt) return null;
      return decodeValue(token.name);
    },
    async delete(key) {
      const id = ids.get(key);
      if (!id) return false;
      const token = listApiTokens().find((entry) => entry.id === id);
      if (!token || token.revokedAt) return false;
      revokeApiToken(id);
      ids.delete(key);
      return true;
    },
    async cleanup() {
      resetApiTokenStore();
      ids.clear();
    },
  };
}

const cases: DriverConformanceCase[] = [
  {
    registrationId: 'artifact-memory',
    driverName: 'in-memory',
    createHarness: createBlobTicketHarness,
  },
  {
    registrationId: 'artifact-s3',
    driverName: 's3 (mocked)',
    createHarness: createMockedS3Harness,
  },
  {
    registrationId: 'artifact-store-memory',
    driverName: 'artifact-store',
    createHarness: createArtifactStoreHarness,
  },
  {
    registrationId: 'artifact-redis-kv',
    driverName: redisUrl ? 'redis-kv' : 'redis-kv (local fake)',
    createHarness: createRedisHarness,
  },
  {
    registrationId: 'artifact-repository-filesystem',
    driverName: 'filesystem-repository',
    createHarness: createRepositoryHarness,
  },
  {
    registrationId: 'run-memory',
    driverName: 'in-memory-runs',
    createHarness: () => createRunHarness(new InMemoryRunDriver(buildMockRuns()), 'run-memory', 'in-memory-runs'),
  },
  {
    registrationId: 'run-kv',
    driverName: 'upstash-kv',
    createHarness: () => createRunHarness(new KVRunDriver(createFakeRunRedis()), 'run-kv', 'upstash-kv'),
  },
  {
    registrationId: 'record-memory',
    driverName: 'in-memory-records',
    createHarness: () =>
      createRecordHarness(
        new InMemoryRecordDriver(),
        'record-memory',
        'in-memory-records',
      ),
  },
  {
    registrationId: 'record-redis',
    driverName: 'upstash-records',
    createHarness: () =>
      createRecordHarness(
        new RedisRecordDriver(createFakeRecordRedis()),
        'record-redis',
        'upstash-records',
      ),
  },
  {
    registrationId: 'token-memory',
    driverName: 'in-memory-api-tokens',
    createHarness: createTokenHarness,
  },
];

const minioResult = readS3Config(process.env);
let minioBucketReady: Promise<void> | undefined;

if (minioResult.enabled) {
  const config = minioResult.config;
  const ensureBucket = async (): Promise<void> => {
    const payloadHash = sha256Hex('');
    const scope = { amzDate: toAmzDate(new Date()), region: config.region, service: 's3' };
    const headers: Record<string, string> = {
      host: new URL(config.endpoint).host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': scope.amzDate,
    };
    const signed = signRequest(
      {
        method: 'PUT',
        path: `/${uriEncode(config.bucket)}`,
        query: {},
        headers,
        payloadHash,
      },
      config.credentials,
      scope,
    );
    const response = await fetch(`${config.endpoint}/${config.bucket}`, {
      method: 'PUT',
      headers: { ...headers, Authorization: signed.authorization },
    });
    if (!response.ok && response.status !== 409) {
      throw new Error(`could not create MinIO bucket: HTTP ${response.status}`);
    }
  };

  cases.push({
    registrationId: 'artifact-s3',
    driverName: 's3 (MinIO)',
    async createHarness() {
      minioBucketReady ??= ensureBucket();
      await minioBucketReady;
      const driver = new S3StorageDriver({ config });
      return createS3Harness(
        driver,
        fetch,
        'artifact-s3',
        's3 (MinIO)',
        async () => {
          await driver.delete('conformance-no-op').catch(() => undefined);
        },
      );
    },
  });
}

runDriverConformanceSuite('storage driver conformance', cases);

describe('shared conformance contract registration', () => {
  it('runs the MinIO leg when the environment is configured', () => {
    expect(cases.some((entry) => entry.driverName === 's3 (MinIO)')).toBe(
      minioResult.enabled,
    );
  });
});
