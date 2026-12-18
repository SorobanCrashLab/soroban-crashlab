import { describe, it, expect, vi } from 'vitest';
import { GraphQLError, parse } from 'graphql';
import { DataLoader, createGatewayLoaders } from './loader';
import {
  DEFAULT_QUERY_LIMITS,
  QueryLimitError,
  analyzeDocument,
  assertWithinLimits,
  clampLimit,
} from './limits';
import { buildCacheKey, createQueryCache } from './cache';
import { createPubSub } from './pubsub';
import { createGatewaySchema } from './schema';
import { createGraphQLGateway } from './gateway';
import { createGraphQLClient, GraphQLClientError } from './client';
import {
  createInMemoryGatewayDataSource,
  type GatewayDataSource,
  type GatewaySeed,
} from './types';
import { POST as graphqlRoute, GET as graphqlGetRoute, getGraphQLGateway } from '@/app/api/graphql/route';
import { POST as graphqlStreamRoute } from '@/app/api/graphql/stream/route';

const seed: GatewaySeed = {
  users: [
    { id: 'u1', name: 'Alice', email: 'alice@example.com' },
    { id: 'u2', name: 'Bob' },
  ],
  campaigns: [{ id: 'camp-1', name: 'nightly', target: 'contracts/**/*.rs', createdAt: '2026-01-01T00:00:00Z' }],
  runs: [
    {
      id: 'run-1',
      campaignId: 'camp-1',
      status: 'FAILED',
      startedAt: '2026-01-01T10:00:00Z',
      finishedAt: '2026-01-01T10:05:00Z',
      crashCount: 6,
      uniqueCrashCount: 2,
      coveragePercent: 80,
      commitSha: 'abc123',
      createdAt: '2026-01-01T10:00:00Z',
    },
    {
      id: 'run-2',
      campaignId: 'camp-1',
      status: 'PASSED',
      crashCount: 0,
      coveragePercent: 90,
      createdAt: '2026-01-02T10:00:00Z',
    },
  ],
  crashes: [
    {
      id: 'c1',
      runId: 'run-1',
      clusterId: 'cl-1',
      signature: 'panic at src/lib.rs:42',
      crashType: 'panic',
      severity: 'CRITICAL',
      occurrences: 5,
      file: 'src/lib.rs',
      line: 42,
      resolved: false,
      assigneeId: 'u1',
    },
    {
      id: 'c2',
      runId: 'run-1',
      clusterId: 'cl-2',
      signature: 'overflow at src/math.rs:7',
      crashType: 'overflow',
      severity: 'LOW',
      occurrences: 1,
      resolved: false,
    },
  ],
  artifacts: [{ id: 'a1', runId: 'run-1', name: 'fuzz-corpus.zip', kind: 'CORPUS', bytes: 1024, createdAt: '2026-01-01T10:01:00Z' }],
  integrations: [{ id: 'i1', provider: 'SLACK', enabled: true, createdAt: '2026-01-01T00:00:00Z' }],
};

function dataAs<T>(body: { data?: unknown; errors?: readonly unknown[] }): T {
  expect(body.errors).toBeUndefined();
  return body.data as T;
}

describe('DataLoader', () => {
  it('batches same-tick loads and caches results', async () => {
    const batchFn = vi.fn(async (keys: readonly string[]) => keys.map((key) => `value:${key}`));
    const loader = new DataLoader<string, string>(batchFn);

    const [a, b] = await Promise.all([loader.load('a'), loader.load('b')]);
    expect(a).toBe('value:a');
    expect(b).toBe('value:b');
    expect(batchFn).toHaveBeenCalledTimes(1);
    expect(batchFn).toHaveBeenCalledWith(['a', 'b']);

    // Cached: no second batch, even on a later tick.
    expect(await loader.load('a')).toBe('value:a');
    expect(batchFn).toHaveBeenCalledTimes(1);

    const many = await loader.loadMany(['b', 'c']);
    expect(many).toEqual(['value:b', 'value:c']);
    expect(batchFn).toHaveBeenCalledTimes(2);
    expect(batchFn).toHaveBeenLastCalledWith(['c']);
  });

  it('deduplicates keys within a tick and supports clearing', async () => {
    const batchFn = vi.fn(async (keys: readonly string[]) => keys.map((key) => key.toUpperCase()));
    const loader = new DataLoader<string, string>(batchFn);
    const [first, second] = await Promise.all([loader.load('x'), loader.load('x')]);
    expect(first).toBe('X');
    expect(second).toBe('X');
    // Concurrent loads share the cached promise, so the key is only queued once.
    expect(batchFn).toHaveBeenCalledWith(['x']);

    loader.clear('x');
    await loader.load('x');
    expect(batchFn).toHaveBeenCalledTimes(2);
    loader.clearAll();
    await loader.load('x');
    expect(batchFn).toHaveBeenCalledTimes(3);
  });

  it('propagates batch errors and evicts rejected keys so they can retry', async () => {
    let fail = true;
    const batchFn = vi.fn(async (keys: readonly string[]) => {
      if (fail) throw new Error('db down');
      return keys.map((key) => key);
    });
    const loader = new DataLoader<string, string>(batchFn);

    await expect(loader.load('k')).rejects.toThrow('db down');
    fail = false;
    await expect(loader.load('k')).resolves.toBe('k');
    expect(batchFn).toHaveBeenCalledTimes(2);

    const bad = new DataLoader<string, string>(async () => []);
    await expect(bad.load('k')).rejects.toThrow('returned 0 values for 1 keys');
  });

  it('creates a loader per loadable entity type', () => {
    const loaders = createGatewayLoaders(createInMemoryGatewayDataSource(seed));
    expect(Object.keys(loaders).sort()).toEqual([
      'artifactById',
      'campaignById',
      'crashById',
      'runById',
      'userById',
    ]);
  });
});

describe('query limits', () => {
  const schema = createGatewaySchema();

  it('measures depth and field costs with the schema', () => {
    const simple = parse('{ runs(limit: 10) { total items { id } } }');
    const metrics = analyzeDocument(simple, DEFAULT_QUERY_LIMITS, undefined, schema);
    // runs = 5 * 10, total = 1, items = 1, id = 1; depth: runs(1) -> items(2) -> id(3)
    expect(metrics).toEqual({ depth: 3, complexity: 53 });
  });

  it('charges variable limits at maxPageSize', () => {
    const doc = parse('query Q($n: Int) { runs(limit: $n) { total } }');
    const metrics = analyzeDocument(doc, DEFAULT_QUERY_LIMITS, 'Q', schema);
    expect(metrics.complexity).toBe(5 * 100 + 1);
    expect(metrics.depth).toBe(2);
  });

  it('follows fragments and inline fragments without looping on cycles', () => {
    const doc = parse(`
      fragment RunFields on Run { id campaign { id } }
      query { run(id: "run-1") { ...RunFields ... on Run { status } } }
    `);
    const metrics = analyzeDocument(doc, DEFAULT_QUERY_LIMITS, undefined, schema);
    expect(metrics.depth).toBe(3);
    expect(metrics.complexity).toBe(5);

    const cyclic = parse(`
      fragment A on Run { id ...B }
      fragment B on Run { id ...A }
      query { run(id: "x") { ...A } }
    `);
    expect(analyzeDocument(cyclic, DEFAULT_QUERY_LIMITS, undefined, schema).depth).toBe(2);
  });

  it('throws coded QueryLimitErrors for deep or complex queries', () => {
    const deep = parse('{ run(id: "run-1") { campaign { runs { id } } } }');
    expect(() => assertWithinLimits(deep, { ...DEFAULT_QUERY_LIMITS, maxDepth: 3 }, undefined, schema)).toThrow(
      QueryLimitError,
    );
    try {
      assertWithinLimits(deep, { ...DEFAULT_QUERY_LIMITS, maxDepth: 3 }, undefined, schema);
    } catch (error) {
      expect((error as GraphQLError).extensions.code).toBe('QUERY_TOO_DEEP');
    }

    const wide = parse('{ crashes(limit: 5) { total items { id } } }');
    try {
      assertWithinLimits(wide, { ...DEFAULT_QUERY_LIMITS, maxComplexity: 10 }, undefined, schema);
      throw new Error('expected throw');
    } catch (error) {
      expect((error as GraphQLError).extensions.code).toBe('QUERY_TOO_COMPLEX');
    }
  });

  it('clamps page limits to configured bounds', () => {
    expect(clampLimit(undefined)).toBe(20);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(-5)).toBe(1);
    expect(clampLimit(50)).toBe(50);
    expect(clampLimit(10_000)).toBe(100);
    expect(clampLimit(500, { defaultPageSize: 10, maxPageSize: 25 })).toBe(25);
  });
});

describe('query cache', () => {
  it('builds stable keys across variable ordering and formatting', () => {
    const a = buildCacheKey('query Q { runs { total } }', { b: 2, a: 1 }, 'Q', 'u1');
    const b = buildCacheKey('query   Q {\n  runs { total }\n}', { a: 1, b: 2 }, 'Q', 'u1');
    expect(a).toBe(b);
    expect(buildCacheKey('query Q { runs { total } }', { a: 1 }, 'Q', 'u2')).not.toBe(a);
    expect(buildCacheKey('query Q { runs { total } }', { a: 1 }, 'Q', null)).toContain('anonymous');
  });

  it('expires entries by TTL and evicts the oldest beyond capacity', () => {
    let now = 1_000;
    const cache = createQueryCache({ ttlMs: 100, maxEntries: 2, now: () => now });
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.size).toBe(2);

    now += 101;
    expect(cache.get('b')).toBeUndefined();
    expect(cache.size).toBe(0);

    cache.set('d', 4);
    cache.delete('d');
    expect(cache.get('d')).toBeUndefined();
  });
});

describe('GraphQL gateway execution', () => {
  function makeGateway(overrides: Partial<Parameters<typeof createGraphQLGateway>[0]> = {}) {
    return createGraphQLGateway({ dataSource: createInMemoryGatewayDataSource(seed), ...overrides });
  }

  it('resolves nested runs, crashes, assignees, campaigns and artifacts', async () => {
    const gateway = makeGateway();
    const result = await gateway.execute({
      query: `{
        run(id: "run-1") {
          id
          status
          uniqueCrashCount
          coveragePercent
          commitSha
          campaign { id name target }
          crashes(severity: CRITICAL, limit: 5) {
            total
            items { id signature severity occurrences file line resolved assignee { id name email } }
          }
          artifacts { id name kind bytes }
        }
      }`,
    });
    expect(result.status).toBe(200);
    const data = dataAs<any>(result.body);
    expect(data.run).toMatchObject({
      id: 'run-1',
      status: 'FAILED',
      uniqueCrashCount: 2,
      coveragePercent: 80,
      commitSha: 'abc123',
      campaign: { id: 'camp-1', name: 'nightly', target: 'contracts/**/*.rs' },
      artifacts: [{ id: 'a1', name: 'fuzz-corpus.zip', kind: 'CORPUS', bytes: 1024 }],
    });
    expect(data.run.crashes).toEqual({
      total: 1,
      items: [
        {
          id: 'c1',
          signature: 'panic at src/lib.rs:42',
          severity: 'CRITICAL',
          occurrences: 5,
          file: 'src/lib.rs',
          line: 42,
          resolved: false,
          assignee: { id: 'u1', name: 'Alice', email: 'alice@example.com' },
        },
      ],
    });
  });

  it('batches identity lookups through DataLoaders (no N+1 on Crash.run)', async () => {
    const inner = createInMemoryGatewayDataSource(seed);
    const getRun = vi.fn((id: string) => inner.getRun(id));
    const dataSource: GatewayDataSource = { ...inner, getRun };
    const gateway = createGraphQLGateway({ dataSource });

    const result = await gateway.execute({
      query: `{
        run(id: "run-1") {
          id
          crashes { items { id run { id } } }
        }
      }`,
    });
    expect(result.body.errors).toBeUndefined();
    // One DataLoader load for run-1, reused by every Crash.run resolver.
    expect(getRun).toHaveBeenCalledTimes(1);
  });

  it('paginates and filters runs, campaigns and crashes', async () => {
    const gateway = makeGateway();
    const result = await gateway.execute({
      query: `{
        runs(status: PASSED) { total items { id status } }
        campaigns { id runs(limit: 1) { id } }
        crashes(runId: "run-1") { total items { id } }
        artifacts(runId: "run-2") { id }
        integrations(provider: SLACK) { id provider enabled }
        analytics(campaignId: "camp-1") {
          totalRuns totalCrashes uniqueCrashes passRate averageCoverage
          crashTrend { date runs crashes }
        }
      }`,
    });
    const data = dataAs<any>(result.body);
    expect(data.runs).toEqual({ total: 1, items: [{ id: 'run-2', status: 'PASSED' }] });
    expect(data.campaigns).toEqual([{ id: 'camp-1', runs: [{ id: 'run-2' }] }]);
    expect(data.crashes.total).toBe(2);
    expect(data.artifacts).toEqual([]);
    expect(data.integrations).toEqual([{ id: 'i1', provider: 'SLACK', enabled: true }]);
    expect(data.analytics).toMatchObject({
      totalRuns: 2,
      totalCrashes: 6,
      uniqueCrashes: 2,
      passRate: 0.5,
      averageCoverage: 85,
    });
    expect(data.analytics.crashTrend).toEqual([
      { date: '2026-01-01', runs: 1, crashes: 6 },
      { date: '2026-01-02', runs: 1, crashes: 0 },
    ]);

    const clamped = await gateway.execute({
      query: '{ crashes(limit: 1000) { items { id } } }',
    });
    // Resolver clamps to maxPageSize (100); only 2 exist, but no error either way.
    expect(dataAs<any>(clamped.body).crashes.items).toHaveLength(2);
  });

  it('returns 400 for syntax, validation, depth and complexity errors', async () => {
    const gateway = makeGateway({ limits: { maxDepth: 3, maxComplexity: 10 } });

    const syntax = await gateway.execute({ query: '{ run(id: "run-1" {' });
    expect(syntax.status).toBe(400);
    expect(syntax.body.errors?.[0]?.message).toContain('Syntax Error');

    const validation = await gateway.execute({ query: '{ run { id } }' });
    expect(validation.status).toBe(400);
    expect(validation.body.errors?.length).toBeGreaterThan(0);

    const deep = await gateway.execute({
      query: '{ run(id: "run-1") { campaign { runs { id } } } }',
    });
    expect(deep.status).toBe(400);
    expect(deep.body.errors?.[0]?.extensions?.code).toBe('QUERY_TOO_DEEP');

    const complex = await gateway.execute({
      query: '{ crashes(limit: 5) { total items { id } } }',
    });
    expect(complex.status).toBe(400);
    expect(complex.body.errors?.[0]?.extensions?.code).toBe('QUERY_TOO_COMPLEX');

    const missing = await gateway.execute({ query: '' });
    expect(missing.status).toBe(400);

    const huge = makeGateway({ limits: { maxQueryLength: 10 } });
    const tooLarge = await huge.execute({ query: '{ runs { total } }' });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.errors?.[0]?.extensions?.code).toBe('QUERY_TOO_LARGE');
  });

  it('caches queries per user scope and never caches mutations', async () => {
    const gateway = makeGateway({ cache: createQueryCache({ ttlMs: 60_000 }) });
    const first = await gateway.execute({ query: '{ runs { total } }' });
    expect(first.cached).toBeUndefined();
    const second = await gateway.execute({ query: '{ runs { total } }' });
    expect(second.cached).toBe(true);
    expect(second.body).toEqual(first.body);

    const alice = await gateway.execute({ query: '{ me { id name } }', user: seed.users![0] });
    const bob = await gateway.execute({ query: '{ me { id name } }', user: seed.users![1] });
    expect(dataAs<any>(alice.body).me).toEqual({ id: 'u1', name: 'Alice' });
    expect(dataAs<any>(bob.body).me).toEqual({ id: 'u2', name: 'Bob' });
    expect(bob.cached).toBeUndefined();

    const mutation = 'mutation { createCampaign(input: { name: "smoke" }) { id name } }';
    const m1 = await gateway.execute({ query: mutation, user: seed.users![0] });
    const m2 = await gateway.execute({ query: mutation, user: seed.users![0] });
    expect(dataAs<any>(m1.body).createCampaign.name).toBe('smoke');
    expect(dataAs<any>(m2.body).createCampaign.id).not.toBe(dataAs<any>(m1.body).createCampaign.id);
    expect(m2.cached).toBeUndefined();

    // Disabling the cache executes every time.
    const uncached = makeGateway({ cache: null });
    await uncached.execute({ query: '{ runs { total } }' });
    const again = await uncached.execute({ query: '{ runs { total } }' });
    expect(again.cached).toBeUndefined();
  });

  it('enforces authentication on mutations and validates inputs', async () => {
    const gateway = makeGateway();
    const unauthenticated = await gateway.execute({
      query: 'mutation { createCampaign(input: { name: "x" }) { id } }',
    });
    expect(unauthenticated.status).toBe(200);
    expect(unauthenticated.body.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');
    expect(unauthenticated.body.data).toBeNull();

    const user = seed.users![0];
    const blank = await gateway.execute({
      query: 'mutation { createCampaign(input: { name: "   " }) { id } }',
      user,
    });
    expect(blank.body.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');

    const created = await gateway.execute({
      query: 'mutation { createCampaign(input: { name: "smoke", target: "src/**" }) { id name target } }',
      user,
    });
    const campaign = dataAs<any>(created.body).createCampaign;
    expect(campaign).toMatchObject({ name: 'smoke', target: 'src/**' });

    const started = await gateway.execute({
      query: `mutation { startRun(input: { campaignId: "${campaign.id}", commitSha: "deadbeef" }) { id status commitSha campaign { id } } }`,
      user,
    });
    expect(dataAs<any>(started.body).startRun).toMatchObject({
      status: 'QUEUED',
      commitSha: 'deadbeef',
      campaign: { id: campaign.id },
    });
  });

  it('supports assign, resolve and integration mutations', async () => {
    const gateway = makeGateway();
    const user = seed.users![0];

    const badAssignee = await gateway.execute({
      query: 'mutation { assignCrash(id: "c2", assigneeId: "nope") { id } }',
      user,
    });
    expect(badAssignee.body.errors?.[0]?.message).toBe('Assignee not found.');

    const assigned = await gateway.execute({
      query: 'mutation { assignCrash(id: "c2", assigneeId: "u2") { id assigneeId assignee { name } } }',
      user,
    });
    expect(dataAs<any>(assigned.body).assignCrash).toEqual({
      id: 'c2',
      assigneeId: 'u2',
      assignee: { name: 'Bob' },
    });

    const resolved = await gateway.execute({
      query: 'mutation { resolveCrash(id: "c2", actor: "alice") { id resolved } }',
      user,
    });
    expect(dataAs<any>(resolved.body).resolveCrash).toEqual({ id: 'c2', resolved: true });

    const missing = await gateway.execute({
      query: 'mutation { resolveCrash(id: "nope") { id } }',
      user,
    });
    expect(dataAs<any>(missing.body).resolveCrash).toBeNull();

    const toggled = await gateway.execute({
      query: 'mutation { setIntegrationEnabled(id: "i1", enabled: false) { id enabled } }',
      user,
    });
    expect(dataAs<any>(toggled.body).setIntegrationEnabled).toEqual({ id: 'i1', enabled: false });
  });
});

describe('subscriptions and pub/sub', () => {
  it('buffers and closes subscriber iterators', async () => {
    const pubsub = createPubSub();
    const iterator = pubsub.subscribe<number>('topic');
    pubsub.publish('topic', 1);
    pubsub.publish('topic', 2);
    expect(await iterator.next()).toEqual({ value: 1, done: false });
    expect(await iterator.next()).toEqual({ value: 2, done: false });

    const pending = iterator.next();
    await iterator.return?.();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });

  it('streams runEvents and crashCreated for matching topics', async () => {
    const gateway = createGraphQLGateway({ dataSource: createInMemoryGatewayDataSource(seed) });
    const subscribed = await gateway.subscribe({
      query: 'subscription { runEvents { type run { id status } crash { id } } }',
    });
    expect(Symbol.asyncIterator in (subscribed as object)).toBe(true);
    const iterator = subscribed as AsyncIterableIterator<any>;

    const nextEvent = iterator.next();
    const started = await gateway.execute({
      query: 'mutation { startRun(input: { campaignId: "camp-1", commitSha: "abc" }) { id status } }',
      user: seed.users![0],
    });
    expect(started.body.errors).toBeUndefined();
    const event = await nextEvent;
    expect(event.value.data.runEvents).toMatchObject({
      type: 'RUN_STARTED',
      run: { status: 'QUEUED' },
    });
    await iterator.return?.();

    const runScoped = (await gateway.subscribe({
      query: 'subscription { runEvents(runId: "run-1") { type crash { id } } }',
    })) as AsyncIterableIterator<any>;
    gateway.publishCrashCreated('run-2', { id: 'c9', runId: 'run-2' });
    gateway.publishCrashCreated('run-1', { id: 'c8', runId: 'run-1' });
    const crashEvent = await runScoped.next();
    expect(crashEvent.value.data.runEvents).toEqual({ type: 'CRASH_CREATED', crash: { id: 'c8' } });
    await runScoped.return?.();

    const crashSub = (await gateway.subscribe({
      query: 'subscription { crashCreated { id } }',
    })) as AsyncIterableIterator<any>;
    const nextCrash = crashSub.next();
    const internal = gateway.publishCrashCreated('run-1', { id: 'c7' });
    void internal;
    expect((await nextCrash).value.data.crashCreated.id).toBe('c7');
    await crashSub.return?.();
  });

  it('rejects non-subscription operations on the streaming path', async () => {
    const gateway = createGraphQLGateway({ dataSource: createInMemoryGatewayDataSource(seed) });
    const result = await gateway.subscribe({ query: '{ runs { total } }' });
    expect(Symbol.asyncIterator in (result as object)).toBe(false);
    expect((result as any).status).toBe(400);
  });

  it('rejects subscriptions sent to the regular execute path', async () => {
    const gateway = createGraphQLGateway({ dataSource: createInMemoryGatewayDataSource(seed) });
    const result = await gateway.execute({ query: 'subscription { crashCreated { id } }' });
    expect(result.status).toBe(400);
    expect(result.body.errors?.[0]?.message).toContain('streaming endpoint');
  });
});

describe('GraphQL client', () => {
  it('posts queries with variables and auth headers', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { runs: { total: 2 } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const client = createGraphQLClient({
      endpoint: 'https://crashlab.dev/api/graphql',
      fetchImpl,
      getToken: () => 'secret-token',
    });
    const data = await client.request<{ runs: { total: number } }>(
      'query Runs { runs { total } }',
      { variables: { limit: 2 }, operationName: 'Runs' },
    );
    expect(data.runs.total).toBe(2);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://crashlab.dev/api/graphql');
    expect(init.headers.Authorization).toBe('Bearer secret-token');
    expect(JSON.parse(init.body)).toEqual({
      query: 'query Runs { runs { total } }',
      variables: { limit: 2 },
      operationName: 'Runs',
    });
  });

  it('throws typed errors for GraphQL errors, HTTP failures and empty data', async () => {
    const gqlError = createGraphQLClient({
      fetchImpl: vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ errors: [{ message: 'Nope', path: ['run'], extensions: { code: 'X' } }] }),
          { status: 200 },
        ),
      ),
    });
    await expect(gqlError.request('{ run(id: "x") { id } }')).rejects.toMatchObject({
      name: 'GraphQLClientError',
      message: 'Nope',
      status: 200,
      errors: [{ message: 'Nope', path: ['run'], extensions: { code: 'X' } }],
    });

    const httpError = createGraphQLClient({
      fetchImpl: vi.fn().mockResolvedValue(new Response('bad gateway', { status: 502 })),
    });
    await expect(httpError.request('{ runs { total } }')).rejects.toThrow('status 502');

    const empty = createGraphQLClient({
      fetchImpl: vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: null }), { status: 200 })),
    });
    await expect(empty.request('{ runs { total } }')).rejects.toBeInstanceOf(GraphQLClientError);
  });
});

describe('GraphQL HTTP routes', () => {
  it('serves SDL on GET and executes queries on POST', async () => {
    const sdl = await graphqlGetRoute();
    expect(sdl.status).toBe(200);
    const sdlText = await sdl.text();
    expect(sdlText).toContain('type Query');
    expect(sdlText).toContain('type Subscription');

    const ok = await graphqlRoute(
      new Request('https://crashlab.dev/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ campaigns { id name } }' }),
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ data: { campaigns: [] } });

    const badJson = await graphqlRoute(
      new Request('https://crashlab.dev/api/graphql', { method: 'POST', body: 'not-json' }),
    );
    expect(badJson.status).toBe(400);

    const missingQuery = await graphqlRoute(
      new Request('https://crashlab.dev/api/graphql', {
        method: 'POST',
        body: JSON.stringify({ variables: {} }),
      }),
    );
    expect(missingQuery.status).toBe(400);

    const invalid = await graphqlRoute(
      new Request('https://crashlab.dev/api/graphql', {
        method: 'POST',
        body: JSON.stringify({ query: '{ nope }' }),
      }),
    );
    expect(invalid.status).toBe(400);
  });

  it('rejects non-subscription and malformed requests on the SSE route', async () => {
    const malformed = await graphqlStreamRoute(
      new Request('https://crashlab.dev/api/graphql/stream', { method: 'POST', body: '{}' }),
    );
    expect(malformed.status).toBe(400);

    const queryOnStream = await graphqlStreamRoute(
      new Request('https://crashlab.dev/api/graphql/stream', {
        method: 'POST',
        body: JSON.stringify({ query: '{ runs { total } }' }),
      }),
    );
    expect(queryOnStream.status).toBe(400);
  });

  it('streams subscription events as SSE and completes on cancel', async () => {
    const gateway = getGraphQLGateway();
    const response = await graphqlStreamRoute(
      new Request('https://crashlab.dev/api/graphql/stream', {
        method: 'POST',
        body: JSON.stringify({ query: 'subscription { crashCreated(runId: "run-42") { id } }' }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.body).not.toBeNull();

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    gateway.publishCrashCreated('run-42', { id: 'c42', runId: 'run-42' });

    let buffer = '';
    for (let attempt = 0; attempt < 5 && !buffer.includes('event: next'); attempt += 1) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    expect(buffer).toContain('event: next');
    expect(buffer).toContain('"id":"c42"');

    await reader.cancel();
  });
});
