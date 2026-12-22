/**
 * Boot-time configuration validation with fail-closed semantics (#2530).
 * 
 * All configuration is validated at startup using zod schemas. Invalid values
 * prevent the process from starting. Secrets are never included in error messages.
 * All errors are collected and reported in a single pass.
 */

import { z } from 'zod';

/**
 * Marks a field as containing secret data. Secret values are never included
 * in validation error messages - only the field name and constraint are shown.
 */
const SECRET_FIELDS = [
  'KV_REST_API_TOKEN',
  'DATABASE_URL',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'MINIO_ACCESS_KEY',
  'MINIO_SECRET_KEY',
  'SESSION_SECRET',
] as const;

type SecretField = typeof SECRET_FIELDS[number];

function isSecretField(field: string): field is SecretField {
  return SECRET_FIELDS.includes(field as SecretField);
}

/**
 * Validates a secret meets minimum security requirements.
 * Rejects common weak values and enforces minimum length.
 */
function secretValidator(minLength: number) {
  return z.string()
    .min(minLength, `must be at least ${minLength} characters`)
    .refine(
      (val) => !['changeme', 'secret', 'password', 'test', 'default'].includes(val.toLowerCase()),
      'value is too weak (common placeholder detected)'
    );
}

/**
 * Base configuration schema with all required fields and their constraints.
 */
const configSchema = z.object({
  // Key-value store (required for caching and session storage)
  KV_REST_API_URL: z.string().url('must be a valid URL'),
  KV_REST_API_TOKEN: secretValidator(32),
  
  // Public-facing URL (required for redirects and links)
  NEXT_PUBLIC_APP_URL: z.string().url('must be a valid URL'),
  
  // Database connection (required)
  DATABASE_URL: z.string()
    .url('must be a valid database connection URL')
    .refine(
      (val) => val.startsWith('postgres://') || val.startsWith('postgresql://'),
      'must be a PostgreSQL connection string'
    ),
  
  // Session security (required)
  SESSION_SECRET: secretValidator(32),
  
  // Server configuration (optional with safe defaults)
  PORT: z.coerce.number()
    .int('must be an integer')
    .min(1, 'must be between 1 and 65535')
    .max(65535, 'must be between 1 and 65535')
    .default(3000),
  
  // Storage backend configuration
  STORAGE_BACKEND: z.enum(['s3', 'minio', 'mock'], {
    errorMap: () => ({ message: 'must be one of: s3, minio, mock' })
  }).default('mock'),
  
  // S3 configuration (required when STORAGE_BACKEND=s3)
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().optional(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  
  // MinIO configuration (required when STORAGE_BACKEND=minio)
  MINIO_ENDPOINT: z.string().url('must be a valid URL').optional(),
  MINIO_ACCESS_KEY: z.string().optional(),
  MINIO_SECRET_KEY: z.string().optional(),
  
  // Development mode flag (optional)
  MOCK_MODE: z.coerce.boolean().default(false),
});

/**
 * Refined schema with cross-field validation rules.
 */
const refinedConfigSchema = configSchema
  .refine(
    (data) => {
      // Mock mode cannot coexist with production storage backends
      if (data.MOCK_MODE && data.STORAGE_BACKEND !== 'mock') {
        return false;
      }
      return true;
    },
    {
      message: 'MOCK_MODE=true conflicts with non-mock STORAGE_BACKEND. Set STORAGE_BACKEND=mock when MOCK_MODE=true, or disable MOCK_MODE.',
      path: ['MOCK_MODE'],
    }
  )
  .refine(
    (data) => {
      // S3 backend requires all S3 credentials
      if (data.STORAGE_BACKEND === 's3') {
        const required = ['S3_BUCKET', 'S3_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;
        const missing = required.filter((field) => !data[field]);
        return missing.length === 0;
      }
      return true;
    },
    (data) => {
      const required = ['S3_BUCKET', 'S3_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;
      const missing = required.filter((field) => !data[field]);
      return {
        message: `STORAGE_BACKEND=s3 requires complete S3 configuration, missing: ${missing.join(', ')}. Set all required S3 variables or switch to STORAGE_BACKEND=mock.`,
        path: ['STORAGE_BACKEND'],
      };
    }
  )
  .refine(
    (data) => {
      // MinIO backend requires all MinIO credentials
      if (data.STORAGE_BACKEND === 'minio') {
        const required = ['MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY'] as const;
        const missing = required.filter((field) => !data[field]);
        return missing.length === 0;
      }
      return true;
    },
    (data) => {
      const required = ['MINIO_ENDPOINT', 'MINIO_ACCESS_KEY', 'MINIO_SECRET_KEY'] as const;
      const missing = required.filter((field) => !data[field]);
      return {
        message: `STORAGE_BACKEND=minio requires complete MinIO configuration, missing: ${missing.join(', ')}. Set all required MinIO variables or switch to STORAGE_BACKEND=mock.`,
        path: ['STORAGE_BACKEND'],
      };
    }
  );

export type ValidatedConfig = z.infer<typeof configSchema>;

/**
 * Validates configuration from environment variables.
 * Returns validation result with all errors collected.
 */
export function validateConfig(): { valid: boolean; errors: string[]; config?: ValidatedConfig } {
  const result = refinedConfigSchema.safeParse(process.env);
  
  if (!result.success) {
    const errors: string[] = [];
    
    for (const issue of result.error.issues) {
      const fieldPath = issue.path.join('.');
      const fieldName = issue.path[0] as string;
      
      // Never include secret values in error messages
      if (isSecretField(fieldName)) {
        errors.push(`config: ${fieldName} ${issue.message}`);
      } else {
        errors.push(`config: ${fieldPath} ${issue.message}`);
      }
    }
    
    return { valid: false, errors };
  }
  
  return { valid: true, errors: [], config: result.data };
}

/**
 * Formats validation errors for display on startup failure.
 * Groups and numbers errors for operator clarity.
 */
export function formatValidationErrors(errors: string[]): string {
  if (errors.length === 0) return '';
  
  const lines = [
    '❌ Configuration validation failed:',
    '',
    ...errors.map((err, idx) => `  ${idx + 1}. ${err}`),
    '',
    'Please fix the above configuration issues and restart the application.',
  ];
  
  return lines.join('\n');
}

/**
 * Validates configuration and throws on failure.
 * This is the entrypoint called by instrumentation.ts at boot.
 * 
 * @throws {Error} with formatted message listing all validation failures
 */
export function validateAndThrow(): ValidatedConfig {
  const result = validateConfig();
  
  if (!result.valid) {
    throw new Error(formatValidationErrors(result.errors));
  }
  
  return result.config!;
}

/**
 * Returns the validated configuration singleton.
 * Must only be called after validateAndThrow() succeeds.
 */
let cachedConfig: ValidatedConfig | null = null;

export function getConfig(): ValidatedConfig {
  if (!cachedConfig) {
    cachedConfig = validateAndThrow();
  }
  return cachedConfig;
}
