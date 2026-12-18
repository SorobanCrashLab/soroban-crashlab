/**
 * Domain types and data-source contract for the GraphQL gateway (#2254).
 *
 * The gateway itself is storage-agnostic: anything that implements
 * `GatewayDataSource` (SQL, REST, in-memory) can be exposed through the
 * schema. Records use string ids and ISO timestamps so resolvers stay thin.
 */

export type RunStatus = 'QUEUED' | 'RUNNING' | 'PASSED' | 'FAILED' | 'CANCELLED' | 'ERROR';
export type CrashSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';
export type ArtifactKind = 'CORPUS' | 'CRASH_BUNDLE' | 'COVERAGE' | 'OTHER';
export type IntegrationProvider =
  | 'SLACK'
  | 'PAGERDUTY'
  | 'GITHUB'
  | 'JIRA'
  | 'LINEAR'
  | 'DISCORD'
  | 'SENTRY';

export interface CampaignRecord {
  id: string;
  name: string;
  target?: string | null;
  createdAt?: string | null;
}

export interface RunRecord {
  id: string;
  campaignId: string;
  status: RunStatus;
  startedAt?: string | null;
  finishedAt?: string | null;
  crashCount: number;
  uniqueCrashCount?: number | null;
  coveragePercent?: number | null;
  commitSha?: string | null;
  createdAt: string;
}

export interface CrashRecord {
  id: string;
  runId: string;
  clusterId: string;
  signature: string;
  crashType: string;
  severity: CrashSeverity;
  occurrences: number;
  file?: string | null;
  line?: number | null;
  resolved: boolean;
  assigneeId?: string | null;
}

export interface ArtifactRecord {
  id: string;
  runId: string;
  name: string;
  kind: ArtifactKind;
  bytes: number;
  createdAt: string;
}

export interface UserRecord {
  id: string;
  name: string;
  email?: string | null;
}

export interface IntegrationRecord {
  id: string;
  provider: IntegrationProvider;
  enabled: boolean;
  createdAt: string;
}

export interface TrendPoint {
  date: string;
  runs: number;
  crashes: number;
}

export interface AnalyticsSnapshot {
  totalRuns: number;
  totalCrashes: number;
  uniqueCrashes: number;
  passRate: number;
  averageCoverage?: number | null;
  crashTrend: TrendPoint[];
}

export interface RunFilter {
  campaignId?: string | null;
  status?: RunStatus | null;
  limit: number;
  offset: number;
}

export interface CrashFilter {
  runId?: string | null;
  severity?: CrashSeverity | null;
  limit: number;
  offset: number;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export type MaybePromise<T> = T | Promise<T>;

export interface GatewayDataSource {
  getRun(id: string): MaybePromise<RunRecord | undefined>;
  listRuns(filter: RunFilter): MaybePromise<Page<RunRecord>>;
  getCampaign(id: string): MaybePromise<CampaignRecord | undefined>;
  listCampaigns(limit: number): MaybePromise<CampaignRecord[]>;
  getCrash(id: string): MaybePromise<CrashRecord | undefined>;
  listCrashes(filter: CrashFilter): MaybePromise<Page<CrashRecord>>;
  getArtifact(id: string): MaybePromise<ArtifactRecord | undefined>;
  listArtifacts(runId?: string | null): MaybePromise<ArtifactRecord[]>;
  getUser(id: string): MaybePromise<UserRecord | undefined>;
  listIntegrations(provider?: IntegrationProvider | null): MaybePromise<IntegrationRecord[]>;
  getAnalytics(campaignId?: string | null): MaybePromise<AnalyticsSnapshot>;

  createCampaign(input: { name: string; target?: string | null }): MaybePromise<CampaignRecord>;
  startRun(input: { campaignId: string; commitSha?: string | null }): MaybePromise<RunRecord>;
  resolveCrash(id: string, actor?: string | null): MaybePromise<CrashRecord | undefined>;
  assignCrash(id: string, assigneeId: string): MaybePromise<CrashRecord | undefined>;
  setIntegrationEnabled(id: string, enabled: boolean): MaybePromise<IntegrationRecord | undefined>;
}

export interface GatewaySeed {
  campaigns?: CampaignRecord[];
  runs?: RunRecord[];
  crashes?: CrashRecord[];
  artifacts?: ArtifactRecord[];
  users?: UserRecord[];
  integrations?: IntegrationRecord[];
  currentUserId?: string;
}

/**
 * In-memory data source used by tests, local development and the default
 * route until a persistent store is wired in. List operations return copies so
 * callers cannot mutate stored records accidentally.
 */
export function createInMemoryGatewayDataSource(seed: GatewaySeed = {}): GatewayDataSource {
  const campaigns = new Map((seed.campaigns ?? []).map((c) => [c.id, { ...c }]));
  const runs = new Map((seed.runs ?? []).map((r) => [r.id, { ...r }]));
  const crashes = new Map((seed.crashes ?? []).map((c) => [c.id, { ...c }]));
  const artifacts = new Map((seed.artifacts ?? []).map((a) => [a.id, { ...a }]));
  const users = new Map((seed.users ?? []).map((u) => [u.id, { ...u }]));
  const integrations = new Map((seed.integrations ?? []).map((i) => [i.id, { ...i }]));
  let sequence = campaigns.size + runs.size + crashes.size + artifacts.size + 1;
  const nextId = (prefix: string) => `${prefix}-${++sequence}`;
  const nowIso = () => new Date().toISOString();

  return {
    getRun: (id) => {
      const run = runs.get(id);
      return run ? { ...run } : undefined;
    },
    listRuns({ campaignId, status, limit, offset }) {
      const all = Array.from(runs.values())
        .filter((run) => (campaignId ? run.campaignId === campaignId : true))
        .filter((run) => (status ? run.status === status : true))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return {
        total: all.length,
        items: all.slice(offset, offset + limit).map((run) => ({ ...run })),
      };
    },
    getCampaign: (id) => {
      const campaign = campaigns.get(id);
      return campaign ? { ...campaign } : undefined;
    },
    listCampaigns(limit) {
      return Array.from(campaigns.values())
        .slice(0, limit)
        .map((campaign) => ({ ...campaign }));
    },
    getCrash: (id) => {
      const crash = crashes.get(id);
      return crash ? { ...crash } : undefined;
    },
    listCrashes({ runId, severity, limit, offset }) {
      const all = Array.from(crashes.values())
        .filter((crash) => (runId ? crash.runId === runId : true))
        .filter((crash) => (severity ? crash.severity === severity : true))
        .sort((a, b) => b.occurrences - a.occurrences);
      return {
        total: all.length,
        items: all.slice(offset, offset + limit).map((crash) => ({ ...crash })),
      };
    },
    getArtifact: (id) => {
      const artifact = artifacts.get(id);
      return artifact ? { ...artifact } : undefined;
    },
    listArtifacts(runId) {
      return Array.from(artifacts.values())
        .filter((artifact) => (runId ? artifact.runId === runId : true))
        .map((artifact) => ({ ...artifact }));
    },
    getUser: (id) => {
      const user = users.get(id);
      return user ? { ...user } : undefined;
    },
    listIntegrations(provider) {
      return Array.from(integrations.values())
        .filter((integration) => (provider ? integration.provider === provider : true))
        .map((integration) => ({ ...integration }));
    },
    getAnalytics(campaignId) {
      const scopedRuns = Array.from(runs.values()).filter((run) =>
        campaignId ? run.campaignId === campaignId : true,
      );
      const runIds = new Set(scopedRuns.map((run) => run.id));
      const scopedCrashes = Array.from(crashes.values()).filter((crash) => runIds.has(crash.runId));
      const finished = scopedRuns.filter((run) => run.status === 'PASSED' || run.status === 'FAILED');
      const passed = finished.filter((run) => run.status === 'PASSED').length;
      const coverageValues = scopedRuns
        .map((run) => run.coveragePercent)
        .filter((value): value is number => typeof value === 'number');
      const byDay = new Map<string, TrendPoint>();
      for (const run of scopedRuns) {
        const date = run.createdAt.slice(0, 10);
        const point = byDay.get(date) ?? { date, runs: 0, crashes: 0 };
        point.runs += 1;
        point.crashes += run.crashCount;
        byDay.set(date, point);
      }
      return {
        totalRuns: scopedRuns.length,
        totalCrashes: scopedCrashes.reduce((sum, crash) => sum + crash.occurrences, 0),
        uniqueCrashes: scopedCrashes.length,
        passRate: finished.length > 0 ? passed / finished.length : 0,
        averageCoverage:
          coverageValues.length > 0
            ? coverageValues.reduce((sum, value) => sum + value, 0) / coverageValues.length
            : null,
        crashTrend: Array.from(byDay.values()).sort((a, b) => a.date.localeCompare(b.date)),
      };
    },
    createCampaign(input) {
      const campaign: CampaignRecord = {
        id: nextId('campaign'),
        name: input.name,
        target: input.target ?? null,
        createdAt: nowIso(),
      };
      campaigns.set(campaign.id, campaign);
      return { ...campaign };
    },
    startRun(input) {
      if (!campaigns.has(input.campaignId)) {
        throw new Error(`Campaign ${input.campaignId} not found`);
      }
      const run: RunRecord = {
        id: nextId('run'),
        campaignId: input.campaignId,
        status: 'QUEUED',
        commitSha: input.commitSha ?? null,
        crashCount: 0,
        uniqueCrashCount: 0,
        createdAt: nowIso(),
      };
      runs.set(run.id, run);
      return { ...run };
    },
    resolveCrash(id, actor) {
      const crash = crashes.get(id);
      if (!crash) return undefined;
      void actor;
      crash.resolved = true;
      return { ...crash };
    },
    assignCrash(id, assigneeId) {
      const crash = crashes.get(id);
      if (!crash) return undefined;
      crash.assigneeId = assigneeId;
      return { ...crash };
    },
    setIntegrationEnabled(id, enabled) {
      const integration = integrations.get(id);
      if (!integration) return undefined;
      integration.enabled = enabled;
      return { ...integration };
    },
  };
}
