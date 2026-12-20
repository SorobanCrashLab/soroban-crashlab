import { describe, expect, it } from 'vitest';
import {
  ConfigValidationError,
  ENV_SCHEMA,
  formatValidationErrors,
  loadConfig,
  validateAndThrow,
  validateConfig,
} from './validate';

function validDevEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    KV_REST_API_URL: 'https://kv.example.com',
    KV_REST_API_TOKEN: 'prod_kv_tok_9f8a7b6c5d4e3f2a',
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    DATABASE_URL: 'postgresql://app:s3cur3_db_p4ss@db.internal:5432/crashlab',
    ...overrides,
  };
}

function validProdEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    KV_REST_API_URL: 'https://kv.crashlab.io',
    KV_REST_API_TOKEN: 'kv_live_token_9f8a7b6c5d4e3f2a',
    NEXT_PUBLIC_APP_URL: 'https://crashlab.io',
    DATABASE_URL: 'postgresql://app:s3cur3_db_p4ss@db.crashlab.io:5432/crashlab',
    STORAGE_BACKEND: 's3',
    S3_BUCKET: 'crashlab-artifacts',
    S3_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7REALKEY',
    AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYREALKEY',
    ...overrides,
  };
}

describe('config validation — fail closed (#2530)', () => {
  it('enforces that no secret in ENV_SCHEMA defines a silent defaultValue', () => {
    for (const field of ENV_SCHEMA) {
      if (field.secret) {
        expect(field.defaultValue).toBeUndefined();
      }
    }

    const badSchema = [
      {
        key: 'CUSTOM_SECRET',
        required: false,
        secret: true,
        defaultValue: 'hardcoded-fallback',
        description: 'test secret',
      },
    ];
    const result = validateConfig({}, badSchema);
    expect(result.valid).toBe(false);
    expect(result.errors[0].key).toBe('CUSTOM_SECRET');
    expect(result.errors[0].problem).toMatch(/defaultValue/i);
  });

  it('loads valid development config into an immutable ValidatedConfig object', () => {
    const config = loadConfig(validDevEnv());
    expect(config.kvRestApiUrl).toBe('https://kv.example.com');
    expect(config.storageBackend).toBe('mock');
    expect(config.mockMode).toBe(false);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('loads valid production config with S3 storage', () => {
    const config = loadConfig(validProdEnv());
    expect(config.storageBackend).toBe('s3');
    expect(config.s3?.bucket).toBe('crashlab-artifacts');
    expect(Object.isFrozen(config.s3)).toBe(true);
  });

  it('fails closed when required fields are missing or whitespace-only and names each field', () => {
    const env = validDevEnv({
      KV_REST_API_URL: undefined,
      KV_REST_API_TOKEN: '   ',
      DATABASE_URL: '',
    });

    const result = validateConfig(env);
    expect(result.valid).toBe(false);
    const keys = result.errors.map((e) => e.key);
    expect(keys).toContain('KV_REST_API_URL');
    expect(keys).toContain('KV_REST_API_TOKEN');
    expect(keys).toContain('DATABASE_URL');

    expect(() => validateAndThrow(env)).toThrow(ConfigValidationError);
    expect(() => loadConfig(env)).toThrow(/KV_REST_API_URL/);
  });

  it('rejects malformed URLs and disallowed protocols without fallback', () => {
    const env = validDevEnv({
      KV_REST_API_URL: 'javascript:alert(1)',
      NEXT_PUBLIC_APP_URL: 'not-a-url',
      DATABASE_URL: 'http://not-postgres.example.com/db',
    });

    const result = validateConfig(env);
    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.key)).toEqual(
      expect.arrayContaining(['KV_REST_API_URL', 'NEXT_PUBLIC_APP_URL', 'DATABASE_URL']),
    );
  });

  it('rejects non-HTTPS endpoints in production', () => {
    const env = validProdEnv({
      KV_REST_API_URL: 'http://kv.crashlab.io',
      NEXT_PUBLIC_APP_URL: 'http://crashlab.io',
    });

    const result = validateConfig(env);
    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.key)).toEqual(
      expect.arrayContaining(['KV_REST_API_URL', 'NEXT_PUBLIC_APP_URL']),
    );
  });

  it('rejects unknown or empty STORAGE_BACKEND instead of silently falling back to mock', () => {
    const unknownBackend = validateConfig(validDevEnv({ STORAGE_BACKEND: 'local-disk' }));
    expect(unknownBackend.valid).toBe(false);
    expect(unknownBackend.errors.some((e) => e.key === 'STORAGE_BACKEND')).toBe(true);

    const blankBackend = validateConfig(validDevEnv({ STORAGE_BACKEND: '   ' }));
    expect(blankBackend.valid).toBe(false);
    expect(blankBackend.errors.some((e) => e.key === 'STORAGE_BACKEND')).toBe(true);
  });

  it('forbids missing or mock STORAGE_BACKEND and MOCK_MODE=true in production', () => {
    const missingBackend = validateConfig(validProdEnv({ STORAGE_BACKEND: undefined }));
    expect(missingBackend.valid).toBe(false);
    expect(missingBackend.errors.some((e) => e.key === 'STORAGE_BACKEND')).toBe(true);

    const mockBackend = validateConfig(validProdEnv({ STORAGE_BACKEND: 'mock' }));
    expect(mockBackend.valid).toBe(false);
    expect(mockBackend.errors.some((e) => e.key === 'STORAGE_BACKEND')).toBe(true);

    const mockMode = validateConfig(validProdEnv({ MOCK_MODE: 'true' }));
    expect(mockMode.valid).toBe(false);
    expect(mockMode.errors.some((e) => e.key === 'MOCK_MODE')).toBe(true);
  });

  it('rejects placeholder or too-short secrets and never leaks secret values in errors', () => {
    const secretCandidates = [
      'changeme',
      'your-api-token',
      '<replace-me>',
      'x9k2z',
      'aaaaaaaa',
      'dev-secret',
    ];
    for (const badSecret of secretCandidates) {
      const result = validateConfig(validDevEnv({ KV_REST_API_TOKEN: badSecret }));
      expect(result.valid).toBe(false);
      expect(result.errors[0].key).toBe('KV_REST_API_TOKEN');
      const formatted = formatValidationErrors(result.errors);
      expect(formatted).toContain('KV_REST_API_TOKEN');
      expect(formatted).not.toContain(badSecret);
    }

    const literalSecret = validateConfig(validDevEnv({ KV_REST_API_TOKEN: 'secret' }));
    expect(literalSecret.valid).toBe(false);
    expect(literalSecret.errors[0].key).toBe('KV_REST_API_TOKEN');

    const weakDbPass = validateConfig(
      validDevEnv({ DATABASE_URL: 'postgresql://app:changeme@db.internal:5432/crashlab' }),
    );
    expect(weakDbPass.valid).toBe(false);
    expect(weakDbPass.errors[0].key).toBe('DATABASE_URL');
    expect(formatValidationErrors(weakDbPass.errors)).not.toContain('changeme');
  });

  it('rejects non-strict boolean values like "1" or "yes" on MOCK_MODE', () => {
    for (const badBool of ['1', 'yes', 'TRUE', 'on', '  ']) {
      const result = validateConfig(validDevEnv({ MOCK_MODE: badBool }));
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.key === 'MOCK_MODE')).toBe(true);
    }
  });

  it('reports every missing S3 or MinIO field individually by name', () => {
    const missingS3 = validateConfig(validDevEnv({ STORAGE_BACKEND: 's3' }));
    expect(missingS3.valid).toBe(false);
    expect(missingS3.errors.map((e) => e.key)).toEqual(
      expect.arrayContaining(['S3_BUCKET', 'S3_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']),
    );

    const missingMinio = validateConfig(validDevEnv({ STORAGE_BACKEND: 'minio' }));
    expect(missingMinio.valid).toBe(false);
    expect(missingMinio.errors.map((e) => e.key)).toEqual(
      expect.arrayContaining(['MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY']),
    );
  });

  it('prevents MOCK_MODE=true from coexisting with non-mock storage backend', () => {
    const env = validDevEnv({
      MOCK_MODE: 'true',
      STORAGE_BACKEND: 'minio',
      MINIO_ENDPOINT: 'http://localhost:9000',
      MINIO_ACCESS_KEY: 'minio_access_key_real',
      MINIO_SECRET_KEY: 'minio_secret_key_real',
    });
    const result = validateConfig(env);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.key === 'MOCK_MODE')).toBe(true);
  });
});
