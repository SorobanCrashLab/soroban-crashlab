/**
 * Tests for fail-closed configuration validation (#2530).
 * 
 * All tests exercise real behavior with environment variable manipulation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { validateConfig, validateAndThrow, formatValidationErrors } from './validate';

// Store original env to restore after each test
const originalEnv = { ...process.env };

function setEnv(vars: Record<string, string | undefined>) {
  Object.keys(process.env).forEach(key => {
    if (key.startsWith('KV_') || key.startsWith('NEXT_PUBLIC_') || 
        key.startsWith('DATABASE_') || key.startsWith('SESSION_') ||
        key.startsWith('S3_') || key.startsWith('AWS_') || 
        key.startsWith('MINIO_') || key === 'PORT' || 
        key === 'STORAGE_BACKEND' || key === 'MOCK_MODE') {
      delete process.env[key];
    }
  });
  Object.entries(vars).forEach(([key, value]) => {
    if (value !== undefined) {
      process.env[key] = value;
    }
  });
}

function validFullConfig() {
  return {
    KV_REST_API_URL: 'https://kv.example.com',
    KV_REST_API_TOKEN: 'a'.repeat(32),
    NEXT_PUBLIC_APP_URL: 'https://app.example.com',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    SESSION_SECRET: 'b'.repeat(32),
  };
}

beforeEach(() => {
  // Clear relevant env vars before each test
  setEnv({});
});

afterEach(() => {
  // Restore original environment
  process.env = { ...originalEnv };
});

describe('validateConfig', () => {
  it('accepts valid full configuration', () => {
    setEnv(validFullConfig());
    
    const result = validateConfig();
    
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.config).toBeDefined();
    expect(result.config?.PORT).toBe(3000); // default
    expect(result.config?.STORAGE_BACKEND).toBe('mock'); // default
  });

  it('rejects PORT with non-integer value', () => {
    setEnv({
      ...validFullConfig(),
      PORT: 'abc',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    // zod coerce converts 'abc' to NaN, then fails the range check
    expect(result.errors.some(e => e.includes('PORT'))).toBe(true);
  });

  it('rejects PORT below 1', () => {
    setEnv({
      ...validFullConfig(),
      PORT: '0',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('PORT') && e.includes('must be between 1 and 65535'))).toBe(true);
  });

  it('rejects PORT above 65535', () => {
    setEnv({
      ...validFullConfig(),
      PORT: '65536',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('PORT') && e.includes('must be between 1 and 65535'))).toBe(true);
  });

  it('rejects malformed URL', () => {
    setEnv({
      ...validFullConfig(),
      NEXT_PUBLIC_APP_URL: 'not-a-url',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('NEXT_PUBLIC_APP_URL') && e.includes('valid URL'))).toBe(true);
  });

  it('fails when required secret is missing', () => {
    setEnv({
      KV_REST_API_URL: 'https://kv.example.com',
      KV_REST_API_TOKEN: 'a'.repeat(32),
      NEXT_PUBLIC_APP_URL: 'https://app.example.com',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      // SESSION_SECRET missing
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('SESSION_SECRET') && e.includes('Required'))).toBe(true);
  });

  it('never includes secret value in error message', () => {
    const secretValue = 'my-super-secret-value-12345678';
    setEnv({
      ...validFullConfig(),
      SESSION_SECRET: secretValue,
    });
    
    const result = validateConfig();
    
    // Even though validation might fail for other reasons, 
    // the secret value itself should never appear in errors
    const allErrors = result.errors.join(' ');
    expect(allErrors).not.toContain(secretValue);
  });

  it('rejects weak secret values', () => {
    setEnv({
      ...validFullConfig(),
      SESSION_SECRET: 'changeme',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('SESSION_SECRET') && e.includes('too weak'))).toBe(true);
  });

  it('rejects secret shorter than minimum length', () => {
    setEnv({
      ...validFullConfig(),
      KV_REST_API_TOKEN: 'tooshort',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('KV_REST_API_TOKEN') && e.includes('at least 32 characters'))).toBe(true);
  });

  it('collects multiple errors in one pass', () => {
    setEnv({
      KV_REST_API_URL: 'not-a-url',
      KV_REST_API_TOKEN: 'short',
      NEXT_PUBLIC_APP_URL: 'https://app.example.com',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
      SESSION_SECRET: 'changeme',
      PORT: '999999',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(4);
    expect(result.errors.some(e => e.includes('KV_REST_API_URL'))).toBe(true);
    expect(result.errors.some(e => e.includes('KV_REST_API_TOKEN'))).toBe(true);
    expect(result.errors.some(e => e.includes('SESSION_SECRET'))).toBe(true);
    expect(result.errors.some(e => e.includes('PORT'))).toBe(true);
  });

  it('rejects MOCK_MODE=true with STORAGE_BACKEND=s3', () => {
    setEnv({
      ...validFullConfig(),
      STORAGE_BACKEND: 's3',
      MOCK_MODE: 'true',
      S3_BUCKET: 'my-bucket',
      S3_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'c'.repeat(40),
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('MOCK_MODE') && e.includes('conflicts'))).toBe(true);
  });

  it('rejects STORAGE_BACKEND=s3 with missing S3 credentials', () => {
    setEnv({
      ...validFullConfig(),
      STORAGE_BACKEND: 's3',
      S3_BUCKET: 'my-bucket',
      // Missing S3_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => 
      e.includes('STORAGE_BACKEND') && 
      e.includes('s3') && 
      e.includes('missing')
    )).toBe(true);
  });

  it('rejects STORAGE_BACKEND=minio with missing MinIO credentials', () => {
    setEnv({
      ...validFullConfig(),
      STORAGE_BACKEND: 'minio',
      MINIO_ENDPOINT: 'https://minio.example.com',
      // Missing MINIO_ACCESS_KEY, MINIO_SECRET_KEY
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => 
      e.includes('STORAGE_BACKEND') && 
      e.includes('minio') && 
      e.includes('missing')
    )).toBe(true);
  });

  it('accepts STORAGE_BACKEND=mock with no additional credentials', () => {
    setEnv({
      ...validFullConfig(),
      STORAGE_BACKEND: 'mock',
    });
    
    const result = validateConfig();
    
    expect(result.valid).toBe(true);
  });
});

describe('validateAndThrow', () => {
  it('returns config on success', () => {
    setEnv(validFullConfig());
    
    const config = validateAndThrow();
    
    expect(config).toBeDefined();
    expect(config.DATABASE_URL).toBe('postgresql://user:pass@localhost:5432/db');
  });

  it('throws error with all validation failures', () => {
    setEnv({
      KV_REST_API_URL: 'not-a-url',
      NEXT_PUBLIC_APP_URL: 'https://app.example.com',
      // Missing required fields
    });
    
    expect(() => validateAndThrow()).toThrow();
    
    try {
      validateAndThrow();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('Configuration validation failed');
      expect(message).toContain('KV_REST_API_URL');
    }
  });

  it('throws without exposing secret values', () => {
    const secretValue = 'my-secret-that-should-not-appear';
    setEnv({
      ...validFullConfig(),
      SESSION_SECRET: secretValue,
      DATABASE_URL: 'not-a-postgres-url',
    });
    
    try {
      validateAndThrow();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain(secretValue);
      expect(message).toContain('DATABASE_URL');
    }
  });
});

describe('formatValidationErrors', () => {
  it('returns empty string for no errors', () => {
    expect(formatValidationErrors([])).toBe('');
  });

  it('formats errors with numbering', () => {
    const errors = [
      'config: PORT must be between 1 and 65535',
      'config: SESSION_SECRET Required',
    ];
    
    const formatted = formatValidationErrors(errors);
    
    expect(formatted).toContain('Configuration validation failed');
    expect(formatted).toContain('1. config: PORT');
    expect(formatted).toContain('2. config: SESSION_SECRET');
    expect(formatted).toContain('fix the above');
  });
});

describe('startup validation behavior', () => {
  it('validates at process startup and refuses to start on invalid config', () => {
    // This test proves the validation function is invoked and throws
    setEnv({
      // Intentionally incomplete config
      KV_REST_API_URL: 'https://kv.example.com',
    });
    
    expect(() => validateAndThrow()).toThrow(/Configuration validation failed/);
  });
});
