// Issue #1842 / #2530 (HRD-070): Boot-time fail-closed configuration validation
// Central schema registry, strict parsing, and actionable field-scoped errors
// with zero silent defaults for secrets or insecure fallbacks in production.

export type StorageBackend = 's3' | 'minio' | 'mock';

export interface EnvVarSchema {
  key: string;
  required: boolean;
  format?: 'url' | 'boolean' | 'number' | 'string';
  secret?: boolean;
  defaultValue?: string;
  allowedValues?: readonly string[];
  allowedProtocols?: readonly string[];
  productionProtocols?: readonly string[];
  minLength?: number;
  description: string;
}

export interface ValidationError {
  key: string;
  problem: string;
  suggestion: string;
}

export interface ValidatedConfig {
  readonly kvRestApiUrl: string;
  readonly kvRestApiToken: string;
  readonly nextPublicAppUrl: string;
  readonly databaseUrl: string;
  readonly storageBackend: StorageBackend;
  readonly mockMode: boolean;
  readonly s3?: Readonly<{
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
  }>;
  readonly minio?: Readonly<{
    endpoint: string;
    accessKey: string;
    secretKey: string;
  }>;
}

export class ConfigValidationError extends Error {
  readonly errors: readonly ValidationError[];

  constructor(errors: readonly ValidationError[]) {
    super(formatValidationErrors([...errors]));
    this.name = 'ConfigValidationError';
    this.errors = Object.freeze([...errors]);
  }
}

const VALID_STORAGE_BACKENDS: readonly StorageBackend[] = ['s3', 'minio', 'mock'];

const INSECURE_SECRET_PATTERNS: readonly RegExp[] = [
  /^(changeme|change[-_]?me|default|secret|password|passwd|placeholder|replace[-_]?me|todo|dummy|example|none|null|undefined|test[-_]?secret|dev[-_]?secret|insecure)$/i,
  /^your[-_].+$/i,
  /^<[^>]+>$/,
  /^(.)\1{5,}$/, // e.g. "00000000", "xxxxxxxx", "aaaaaaaa"
];

const DEFAULT_MIN_SECRET_LENGTH = 8;

// Central registry of all environment variables.
// Invariant: secret entries MUST NEVER declare a defaultValue.
export const ENV_SCHEMA: readonly EnvVarSchema[] = Object.freeze([
  {
    key: 'KV_REST_API_URL',
    required: true,
    format: 'url',
    allowedProtocols: ['https:', 'http:'],
    productionProtocols: ['https:'],
    secret: false,
    description: 'Vercel KV REST API endpoint for key-value storage',
  },
  {
    key: 'KV_REST_API_TOKEN',
    required: true,
    secret: true,
    minLength: DEFAULT_MIN_SECRET_LENGTH,
    description: 'Vercel KV authentication token',
  },
  {
    key: 'NEXT_PUBLIC_APP_URL',
    required: true,
    format: 'url',
    allowedProtocols: ['https:', 'http:'],
    productionProtocols: ['https:'],
    secret: false,
    description: 'Public-facing application URL for redirects and links',
  },
  {
    key: 'DATABASE_URL',
    required: true,
    format: 'url',
    allowedProtocols: ['postgres:', 'postgresql:'],
    productionProtocols: ['postgres:', 'postgresql:'],
    secret: true,
    description: 'PostgreSQL connection string',
  },
  {
    key: 'STORAGE_BACKEND',
    required: false,
    defaultValue: 'mock',
    allowedValues: VALID_STORAGE_BACKENDS,
    description: 'Storage backend: "s3", "minio", or "mock" (must be "s3" or "minio" in production)',
  },
  {
    key: 'S3_BUCKET',
    required: false,
    description: 'S3 bucket name (required if STORAGE_BACKEND=s3)',
  },
  {
    key: 'S3_REGION',
    required: false,
    description: 'S3 region (required if STORAGE_BACKEND=s3)',
  },
  {
    key: 'AWS_ACCESS_KEY_ID',
    required: false,
    secret: true,
    minLength: DEFAULT_MIN_SECRET_LENGTH,
    description: 'AWS credentials (required if STORAGE_BACKEND=s3)',
  },
  {
    key: 'AWS_SECRET_ACCESS_KEY',
    required: false,
    secret: true,
    minLength: DEFAULT_MIN_SECRET_LENGTH,
    description: 'AWS credentials (required if STORAGE_BACKEND=s3)',
  },
  {
    key: 'MINIO_ENDPOINT',
    required: false,
    format: 'url',
    allowedProtocols: ['https:', 'http:'],
    productionProtocols: ['https:'],
    description: 'MinIO endpoint (required if STORAGE_BACKEND=minio)',
  },
  {
    key: 'MINIO_ACCESS_KEY',
    required: false,
    secret: true,
    minLength: DEFAULT_MIN_SECRET_LENGTH,
    description: 'MinIO credentials (required if STORAGE_BACKEND=minio)',
  },
  {
    key: 'MINIO_SECRET_KEY',
    required: false,
    secret: true,
    minLength: DEFAULT_MIN_SECRET_LENGTH,
    description: 'MinIO credentials (required if STORAGE_BACKEND=minio)',
  },
  {
    key: 'MOCK_MODE',
    required: false,
    format: 'boolean',
    defaultValue: 'false',
    description: 'Enable mock mode for development (forbidden in production)',
  },
]);

function isProductionEnv(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV?.trim() === 'production';
}

function getRawEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return env[key];
}

function getTrimmedEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = getRawEnvValue(env, key);
  if (raw === undefined) return undefined;
  return raw.trim();
}

function validateUrl(
  value: string,
  allowedProtocols?: readonly string[],
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: 'is not a valid URL' };
  }

  if (!parsed.hostname) {
    return { ok: false, reason: 'must include a hostname' };
  }

  if (allowedProtocols && !allowedProtocols.includes(parsed.protocol)) {
    return {
      ok: false,
      reason: `uses disallowed protocol "${parsed.protocol}" (allowed: ${allowedProtocols.join(', ')})`,
    };
  }

  return { ok: true, url: parsed };
}

function validateBoolean(value: string): boolean {
  return value === 'true' || value === 'false';
}

function validateNumber(value: string): boolean {
  if (value === '') return false;
  const n = Number(value);
  return Number.isFinite(n);
}

function isInsecurePlaceholderSecret(value: string): boolean {
  return INSECURE_SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function validateSecretStrength(
  schema: EnvVarSchema,
  value: string,
  errors: ValidationError[],
): void {
  // Never echo the raw secret value in error messages.
  if (schema.format === 'url') {
    // For secret URLs like DATABASE_URL, check embedded password if present.
    try {
      const parsed = new URL(value);
      if (parsed.password && isInsecurePlaceholderSecret(parsed.password)) {
        errors.push({
          key: schema.key,
          problem: `${schema.key} contains an insecure placeholder password`,
          suggestion: `Replace the placeholder password in ${schema.key} with a strong secret.`,
        });
      }
    } catch {
      // URL format error is reported separately by format validation.
    }
    return;
  }

  const minLength = schema.minLength ?? DEFAULT_MIN_SECRET_LENGTH;
  if (value.length < minLength) {
    errors.push({
      key: schema.key,
      problem: `${schema.key} is too short (must be at least ${minLength} characters)`,
      suggestion: `Provide a strong secret value of at least ${minLength} characters for ${schema.key}.`,
    });
    return;
  }

  if (isInsecurePlaceholderSecret(value)) {
    errors.push({
      key: schema.key,
      problem: `${schema.key} uses a disallowed placeholder or default secret value`,
      suggestion: `Replace ${schema.key} with a real secret provisioned from your secret manager.`,
    });
  }
}

function validateSchemaInvariants(
  schemas: readonly EnvVarSchema[],
  errors: ValidationError[],
): void {
  for (const schema of schemas) {
    if (schema.secret && schema.defaultValue !== undefined) {
      errors.push({
        key: schema.key,
        problem: `Secret field ${schema.key} must not define a silent defaultValue`,
        suggestion: `Remove defaultValue from the schema definition for ${schema.key}.`,
      });
    }
  }
}

function validateStorageBackendCoherence(
  env: NodeJS.ProcessEnv,
  isProd: boolean,
  errors: ValidationError[],
): void {
  const rawBackend = getTrimmedEnvValue(env, 'STORAGE_BACKEND');
  const rawMockMode = getTrimmedEnvValue(env, 'MOCK_MODE');

  if (isProd && rawMockMode === 'true') {
    errors.push({
      key: 'MOCK_MODE',
      problem: 'MOCK_MODE=true is forbidden when NODE_ENV=production',
      suggestion: 'Unset MOCK_MODE or set MOCK_MODE=false in production.',
    });
  }

  if (isProd && rawBackend === undefined) {
    errors.push({
      key: 'STORAGE_BACKEND',
      problem: 'STORAGE_BACKEND is required in production (no silent fallback to "mock")',
      suggestion: 'Explicitly set STORAGE_BACKEND to "s3" or "minio" with its credentials.',
    });
    return;
  }

  // If rawBackend is explicitly set to an invalid value, field validation already
  // recorded an error; do not fall back to "mock" and mask it.
  if (
    rawBackend !== undefined &&
    !VALID_STORAGE_BACKENDS.includes(rawBackend as StorageBackend)
  ) {
    return;
  }

  const backend: StorageBackend = (rawBackend as StorageBackend | undefined) ?? 'mock';
  const mockMode = rawMockMode === 'true';

  if (isProd && backend === 'mock') {
    errors.push({
      key: 'STORAGE_BACKEND',
      problem: 'STORAGE_BACKEND=mock is forbidden when NODE_ENV=production',
      suggestion: 'Set STORAGE_BACKEND to "s3" or "minio" and provide its credentials.',
    });
  }

  if (mockMode && backend !== 'mock') {
    errors.push({
      key: 'MOCK_MODE',
      problem: `MOCK_MODE=true conflicts with STORAGE_BACKEND=${backend}`,
      suggestion: 'Set STORAGE_BACKEND=mock when MOCK_MODE=true, or set MOCK_MODE=false.',
    });
  }

  if (backend === 's3') {
    const s3Vars = ['S3_BUCKET', 'S3_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;
    for (const key of s3Vars) {
      const value = getTrimmedEnvValue(env, key);
      if (!value) {
        errors.push({
          key,
          problem: `${key} is required when STORAGE_BACKEND=s3`,
          suggestion: `Set ${key} in your environment for S3 storage.`,
        });
      }
    }
  }

  if (backend === 'minio') {
    const minioVars = ['MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY'] as const;
    for (const key of minioVars) {
      const value = getTrimmedEnvValue(env, key);
      if (!value) {
        errors.push({
          key,
          problem: `${key} is required when STORAGE_BACKEND=minio`,
          suggestion: `Set ${key} in your environment for MinIO storage.`,
        });
      }
    }
  }
}

export function validateConfig(
  env: NodeJS.ProcessEnv = process.env,
  schemas: readonly EnvVarSchema[] = ENV_SCHEMA,
): { valid: boolean; errors: ValidationError[] } {
  const errors: ValidationError[] = [];
  const isProd = isProductionEnv(env);

  validateSchemaInvariants(schemas, errors);

  for (const schema of schemas) {
    const rawValue = getRawEnvValue(env, schema.key);
    const value = rawValue?.trim();

    // Missing or empty/whitespace-only required variable
    if (schema.required && !value) {
      errors.push({
        key: schema.key,
        problem:
          rawValue !== undefined
            ? `${schema.key} is set but empty or whitespace-only`
            : `${schema.key} is required but not set`,
        suggestion: `Set ${schema.key} in your environment. ${schema.description}`,
      });
      continue;
    }

    // Explicitly set optional variable that is empty or whitespace-only must fail closed
    // instead of silently falling back to a default.
    if (rawValue !== undefined && value === '') {
      errors.push({
        key: schema.key,
        problem: `${schema.key} is set but empty or whitespace-only (silent fallback is disallowed)`,
        suggestion: `Provide a valid value for ${schema.key} or unset it if optional.`,
      });
      continue;
    }

    if (!value) {
      continue;
    }

    // Enumerated values
    if (schema.allowedValues && !schema.allowedValues.includes(value)) {
      errors.push({
        key: schema.key,
        problem: `${schema.key} has invalid value "${schema.secret ? '[redacted]' : value}" (allowed: ${schema.allowedValues.join(', ')})`,
        suggestion: `Set ${schema.key} to one of: ${schema.allowedValues.join(', ')}.`,
      });
      continue;
    }

    // Format validation
    if (schema.format === 'url') {
      const protocols = isProd
        ? (schema.productionProtocols ?? schema.allowedProtocols)
        : schema.allowedProtocols;
      const urlResult = validateUrl(value, protocols);
      if (!urlResult.ok) {
        errors.push({
          key: schema.key,
          problem: `${schema.key} ${urlResult.reason}`,
          suggestion: protocols
            ? `Provide a valid URL using one of: ${protocols.join(', ')}.`
            : 'Provide a valid URL (e.g., https://example.com).',
        });
        continue;
      }
    } else if (schema.format === 'boolean' && !validateBoolean(value)) {
      errors.push({
        key: schema.key,
        problem: `${schema.key} has invalid boolean value "${value}" (expected "true" or "false")`,
        suggestion: `Set ${schema.key} to "true" or "false".`,
      });
      continue;
    } else if (schema.format === 'number' && !validateNumber(value)) {
      errors.push({
        key: schema.key,
        problem: `${schema.key} has invalid number value "${value}"`,
        suggestion: `Provide a finite numeric value for ${schema.key}.`,
      });
      continue;
    }

    if (schema.secret) {
      validateSecretStrength(schema, value, errors);
    }
  }

  validateStorageBackendCoherence(env, isProd, errors);

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function formatValidationErrors(errors: ValidationError[]): string {
  if (errors.length === 0) return '';

  const lines = [
    'Configuration validation failed:',
    '',
    ...errors.map(
      (err, idx) =>
        `${idx + 1}. ${err.key}:\n   Problem: ${err.problem}\n   Fix: ${err.suggestion}\n`,
    ),
    'Please fix the above configuration issues and restart the application.',
  ];

  return lines.join('\n');
}

export function validateAndThrow(env: NodeJS.ProcessEnv = process.env): void {
  const result = validateConfig(env);
  if (!result.valid) {
    throw new ConfigValidationError(result.errors);
  }
}

/**
 * Strictly parses and validates configuration, returning an immutable config
 * object or throwing `ConfigValidationError` on any invalid, missing, or
 * insecure setting.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Readonly<ValidatedConfig> {
  validateAndThrow(env);

  const storageBackend = (getTrimmedEnvValue(env, 'STORAGE_BACKEND') ?? 'mock') as StorageBackend;
  const mockMode = getTrimmedEnvValue(env, 'MOCK_MODE') === 'true';

  const config: ValidatedConfig = {
    kvRestApiUrl: getTrimmedEnvValue(env, 'KV_REST_API_URL')!,
    kvRestApiToken: getTrimmedEnvValue(env, 'KV_REST_API_TOKEN')!,
    nextPublicAppUrl: getTrimmedEnvValue(env, 'NEXT_PUBLIC_APP_URL')!,
    databaseUrl: getTrimmedEnvValue(env, 'DATABASE_URL')!,
    storageBackend,
    mockMode,
    ...(storageBackend === 's3'
      ? {
          s3: Object.freeze({
            bucket: getTrimmedEnvValue(env, 'S3_BUCKET')!,
            region: getTrimmedEnvValue(env, 'S3_REGION')!,
            accessKeyId: getTrimmedEnvValue(env, 'AWS_ACCESS_KEY_ID')!,
            secretAccessKey: getTrimmedEnvValue(env, 'AWS_SECRET_ACCESS_KEY')!,
          }),
        }
      : {}),
    ...(storageBackend === 'minio'
      ? {
          minio: Object.freeze({
            endpoint: getTrimmedEnvValue(env, 'MINIO_ENDPOINT')!,
            accessKey: getTrimmedEnvValue(env, 'MINIO_ACCESS_KEY')!,
            secretKey: getTrimmedEnvValue(env, 'MINIO_SECRET_KEY')!,
          }),
        }
      : {}),
  };

  return Object.freeze(config);
}
