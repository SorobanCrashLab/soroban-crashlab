export type StorageDriverFamily =
  | 'artifact-blob'
  | 'artifact-bytes'
  | 'artifact-repository'
  | 'run'
  | 'record'
  | 'token';

export interface StorageDriverRegistration {
  readonly id: string;
  readonly family: StorageDriverFamily;
  readonly name: string;
  readonly selectable: boolean;
  readonly differences: readonly string[];
}

export const STORAGE_DRIVER_REGISTRY: readonly StorageDriverRegistration[] = [
  {
    id: 'artifact-memory',
    family: 'artifact-blob',
    name: 'in-memory',
    selectable: true,
    differences: [
      'Tickets are local URLs and issuing a ticket records the object immediately.',
      'Object bytes are held in process memory and never survive a restart.',
    ],
  },
  {
    id: 'artifact-s3',
    family: 'artifact-blob',
    name: 's3',
    selectable: true,
    differences: [
      'Tickets are SigV4 presigned URLs; the browser uploads or downloads bytes directly.',
      'HEAD and DELETE are signed server-side, and DELETE of a missing key succeeds.',
    ],
  },
  {
    id: 'artifact-store-memory',
    family: 'artifact-bytes',
    name: 'artifact-store',
    selectable: false,
    differences: [
      'Stores tenant-scoped bytes in process memory with a SHA-256 checksum.',
      'Has no ticket surface; the shared suite exercises only its byte-level behavior.',
    ],
  },
  {
    id: 'artifact-redis-kv',
    family: 'artifact-bytes',
    name: 'redis-kv',
    selectable: false,
    differences: [
      'Stores raw bytes in a live Redis KV instance under a per-run prefix.',
      'Runs only when CRASHLAB_REDIS_URL or REDIS_URL is configured.',
    ],
  },
  {
    id: 'artifact-repository-filesystem',
    family: 'artifact-repository',
    name: 'filesystem-repository',
    selectable: true,
    differences: [
      'Stores artifacts as files in CRASHLAB_ARTIFACT_DIR or the OS temp directory.',
      'Keys are hashed to safe file names; IDs and listing come from file metadata.',
    ],
  },
  {
    id: 'run-memory',
    family: 'run',
    name: 'in-memory-runs',
    selectable: true,
    differences: [
      'Stores run records and artifact bytes in process memory.',
      'deleteRun removes every artifact attached to that run.',
    ],
  },
  {
    id: 'run-kv',
    family: 'run',
    name: 'upstash-kv',
    selectable: true,
    differences: [
      'Stores run and artifact metadata in Upstash KV; artifact bytes live in the upload store.',
      'The shared suite encodes payload bytes in artifact metadata so both drivers are compared.',
    ],
  },
  {
    id: 'record-memory',
    family: 'record',
    name: 'in-memory-records',
    selectable: true,
    differences: [
      'Enforces TTL on read and keeps indexes and append-only logs in process memory.',
      'updateRecordIfPresent is an in-process existence check, not a distributed CAS.',
    ],
  },
  {
    id: 'record-redis',
    family: 'record',
    name: 'upstash-records',
    selectable: true,
    differences: [
      'Delegates TTL to Redis EX and conditional writes to SET XX.',
      'List and log ordering is normalized by the driver because Redis sets are unordered.',
    ],
  },
  {
    id: 'token-memory',
    family: 'token',
    name: 'in-memory-api-tokens',
    selectable: false,
    differences: [
      'Stores only SHA-256 hashes; the shared suite maps conformance values to token names.',
      'Deletion is revocation, so a deleted token remains listable for audit.',
    ],
  },
];

export function assertRegisteredStorageDriver(
  family: StorageDriverFamily,
  name: string,
): void {
  const registered = STORAGE_DRIVER_REGISTRY.some(
    (entry) => entry.family === family && entry.name === name,
  );
  if (!registered) {
    throw new Error(
      `Unregistered storage driver "${name}" (${family}). Add it to STORAGE_DRIVER_REGISTRY and the shared conformance suite.`,
    );
  }
}
