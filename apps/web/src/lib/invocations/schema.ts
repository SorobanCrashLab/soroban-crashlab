export type AbiType =
  | { kind: 'string' | 'bool' | 'u32' | 'i32' | 'u64' | 'i64' | 'address' | 'bytes' }
  | { kind: 'vec'; element: AbiType }
  | { kind: 'map'; key: AbiType; value: AbiType }
  | { kind: 'struct'; fields: Array<{ name: string; type: AbiType }> }
  | { kind: 'enum'; variants: string[] };

export interface AbiArgument {
  name: string;
  type: AbiType;
  required?: boolean;
  description?: string;
}

export interface ContractFunction {
  name: string;
  args: AbiArgument[];
  mutability?: 'read' | 'write';
  description?: string;
}

export interface ContractSpec {
  contractId: string;
  name: string;
  network: string;
  functions: ContractFunction[];
}

export interface InvocationStep {
  id: string;
  contractId: string;
  functionName: string;
  args: Record<string, unknown>;
  dependsOn?: string;
  condition?: string;
}

export interface LedgerContext {
  /** Ledger sequence the invocation was recorded against. */
  sequence: number;
  /** ISO-8601 close time for the recorded ledger. */
  timestamp: string;
  /** Network passphrase (e.g. "Test SDF Network ; September 2015"). */
  networkPassphrase: string;
}

export type AuthMode = 'none' | 'source_account' | 'simulate' | 'wallet';

export interface InvocationAuthContext {
  mode: AuthMode;
  /** Optional secret material. Never exported; stripped by redactScenario(). */
  secret?: string;
}

/**
 * Versioned, replay-complete invocation record. Version 2 includes the full
 * execution context (ledger, auth, artifact hash) required to replay.
 */
export interface InvocationScenario {
  version: 2;
  name: string;
  network: string;
  invoker: string;
  budget: number;
  ledger: LedgerContext;
  auth: InvocationAuthContext;
  /** Hash of the contract artifact/WASM the invocation targets. */
  artifactHash: string;
  steps: InvocationStep[];
}

export const SAMPLE_CONTRACT: ContractSpec = {
  contractId: 'CCALLBUILDERDEMO000000000000000000000000000000000000000000000000',
  name: 'Counter example',
  network: 'testnet',
  functions: [
    { name: 'get', args: [], mutability: 'read', description: 'Read the current counter value.' },
    { name: 'increment', args: [{ name: 'by', type: { kind: 'u32' }, description: 'Amount to add.' }], mutability: 'write' },
    { name: 'set_label', args: [{ name: 'label', type: { kind: 'string' } }], mutability: 'write' },
    { name: 'set_owner', args: [{ name: 'owner', type: { kind: 'address' } }], mutability: 'write' },
  ],
};

const MAX_DEPTH = 8;
export function validateValue(type: AbiType, value: unknown, path = 'value', depth = 0): string[] {
  if (depth > MAX_DEPTH) return [`${path}: value is nested too deeply.`];
  if (value === undefined || value === null || value === '') return [`${path}: value is required.`];
  switch (type.kind) {
    case 'string': return typeof value === 'string' ? [] : [`${path}: enter text.`];
    case 'address': return typeof value === 'string' && /^G[A-Z2-7]{55}$/.test(value) ? [] : [`${path}: enter a valid Stellar public address.`];
    case 'bool': return typeof value === 'boolean' ? [] : [`${path}: choose true or false.`];
    case 'bytes': return typeof value === 'string' && /^(?:[0-9a-fA-F]{2})*$/.test(value) ? [] : [`${path}: enter an even-length hexadecimal byte string.`];
    case 'u32':
    case 'u64': {
      const n = typeof value === 'number' ? value : Number(value);
      const max = type.kind === 'u32' ? 0xffff_ffff : Number.MAX_SAFE_INTEGER;
      return Number.isSafeInteger(n) && n >= 0 && n <= max ? [] : [`${path}: enter a valid ${type.kind} integer.`];
    }
    case 'i32':
    case 'i64': {
      const n = typeof value === 'number' ? value : Number(value);
      const max = type.kind === 'i32' ? 0x7fff_ffff : Number.MAX_SAFE_INTEGER;
      const min = type.kind === 'i32' ? -0x8000_0000 : Number.MIN_SAFE_INTEGER;
      return Number.isSafeInteger(n) && n >= min && n <= max ? [] : [`${path}: enter a valid ${type.kind} integer.`];
    }
    case 'enum': return typeof value === 'string' && type.variants.includes(value) ? [] : [`${path}: choose one of ${type.variants.join(', ')}.`];
    case 'vec': {
      if (!Array.isArray(value)) return [`${path}: enter a JSON array.`];
      return value.flatMap((item, index) => validateValue(type.element, item, `${path}[${index}]`, depth + 1));
    }
    case 'map': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${path}: enter a JSON object.`];
      return Object.entries(value).flatMap(([key, item]) => [
        ...validateValue(type.key, key, `${path} key`, depth + 1),
        ...validateValue(type.value, item, `${path}.${key}`, depth + 1),
      ]);
    }
    case 'struct': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${path}: enter a JSON object.`];
      return type.fields.flatMap((field) => validateValue(field.type, (value as Record<string, unknown>)[field.name], `${path}.${field.name}`, depth + 1));
    }
  }
}

export function validateScenario(scenario: InvocationScenario, specs: ContractSpec[]): string[] {
  const errors: string[] = [];
  if (!scenario.name.trim()) errors.push('Scenario name is required.');
  if (!scenario.steps.length) errors.push('Add at least one call.');
  if (!Number.isSafeInteger(scenario.budget) || scenario.budget < 1 || scenario.budget > 100_000_000) errors.push('Budget must be between 1 and 100,000,000 instructions.');
  if (!Number.isSafeInteger(scenario.ledger.sequence) || scenario.ledger.sequence < 0) errors.push('Ledger sequence must be a non-negative integer.');
  if (!scenario.ledger.timestamp || Number.isNaN(Date.parse(scenario.ledger.timestamp))) errors.push('Ledger timestamp must be a valid ISO-8601 timestamp.');
  if (!scenario.ledger.networkPassphrase.trim()) errors.push('Ledger network passphrase is required.');
  if (!['none', 'source_account', 'simulate', 'wallet'].includes(scenario.auth.mode)) errors.push('Auth mode is invalid.');
  if (!/^[0-9a-fA-F]{64}$/.test(scenario.artifactHash)) errors.push('Artifact hash must be a 64-char hex SHA-256.');
  const ids = new Set<string>();
  scenario.steps.forEach((step, index) => {
    const prefix = `Step ${index + 1}`;
    if (ids.has(step.id)) errors.push(`${prefix}: duplicate step id.`);
    const spec = specs.find((item) => item.contractId === step.contractId);
    const fn = spec?.functions.find((item) => item.name === step.functionName);
    if (!spec || !fn) { errors.push(`${prefix}: select a known contract function.`); return; }
    if (step.dependsOn && !ids.has(step.dependsOn)) errors.push(`${prefix}: dependency must refer to an earlier step.`);
    fn.args.forEach((arg) => errors.push(...validateValue(arg.type, step.args[arg.name], `${prefix} · ${arg.name}`)));
    ids.add(step.id);
  });
  return errors;
}

export function isContractSpec(value: unknown): value is ContractSpec {
  if (!value || typeof value !== 'object') return false;
  const spec = value as ContractSpec;
  return typeof spec.contractId === 'string' && typeof spec.name === 'string' && typeof spec.network === 'string'
    && Array.isArray(spec.functions) && spec.functions.every((fn) => typeof fn.name === 'string' && Array.isArray(fn.args));
}

export class LegacyScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegacyScenarioError';
  }
}

/** Strip sensitive auth material before sharing/exporting a scenario. */
export function redactScenario(scenario: InvocationScenario): InvocationScenario {
  const { secret: _secret, ...safeAuth } = scenario.auth;
  return { ...scenario, auth: safeAuth };
}

function isLedgerContext(value: unknown): value is LedgerContext {
  if (!value || typeof value !== 'object') return false;
  const l = value as Partial<LedgerContext>;
  return typeof l.sequence === 'number' && Number.isSafeInteger(l.sequence) && l.sequence >= 0
    && typeof l.timestamp === 'string' && l.timestamp.length > 0
    && typeof l.networkPassphrase === 'string' && l.networkPassphrase.length > 0;
}

function isAuthContext(value: unknown): value is InvocationAuthContext {
  if (!value || typeof value !== 'object') return false;
  const a = value as Partial<InvocationAuthContext>;
  return a.mode === 'none' || a.mode === 'source_account' || a.mode === 'simulate' || a.mode === 'wallet';
}

/**
 * Parses a persisted scenario bundle. Bundles without the current `version`
 * (legacy exports) fail with an explicit error instead of being half-read, so
 * a replay never runs with silently dropped ledger/auth context.
 */
export function parseScenarioBundle(text: string): InvocationScenario {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new LegacyScenarioError('Scenario bundle is not valid JSON.'); }
  if (!value || typeof value !== 'object') throw new LegacyScenarioError('Scenario bundle must be a JSON object.');
  const s = value as Record<string, unknown>;
  if (s.version !== 2) {
    if (s.version === undefined || s.version === 1) {
      throw new LegacyScenarioError(
        s.version === undefined
          ? 'Legacy scenario bundle: missing "version". Re-export it with the current composer.'
          : 'Legacy scenario bundle version 1 is missing ledger/auth/artifact context. Re-export it with the current composer.',
      );
    }
    throw new LegacyScenarioError(`Unsupported scenario bundle version ${String(s.version)} (expected 2).`);
  }
  if (typeof s.name !== 'string' || typeof s.network !== 'string' || typeof s.invoker !== 'string'
    || typeof s.budget !== 'number' || !Array.isArray(s.steps)
    || typeof s.artifactHash !== 'string' || !isLedgerContext(s.ledger) || !isAuthContext(s.auth)) {
    throw new LegacyScenarioError('Scenario bundle is missing required context (name, network, invoker, budget, ledger, auth, artifactHash, steps).');
  }
  // Always return a redacted/clean object (never carry secrets forward).
  const base = s as unknown as InvocationScenario;
  return redactScenario(base);
}
