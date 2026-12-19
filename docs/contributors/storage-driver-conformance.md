# Storage driver conformance

Issue #2559 requires one behavioral contract for every storage driver in the
web app. The contract is executable, not descriptive: a driver is conformant
only when the shared suite passes against it.

## Sources of truth

- `apps/web/src/lib/storage/driver-registry.ts` is the canonical driver list.
  Each entry carries a stable id, a driver family, the production driver name,
  whether a selector can return it, and its documented differences.
- `apps/web/src/lib/storage/driver-conformance.ts` defines the shared suite.
- `apps/web/src/lib/storage/driver-conformance.test.ts` supplies a harness for
  every registry entry and runs the suite.
- `.github/workflows/storage-minio.yml` runs the suite on storage-touching PRs
  (in-memory plus Redis) and nightly (also MinIO). `web-gate.yml` also runs all
  unit tests, so a new harness cannot hide from CI.

## Contract

Every harness must pass the same statements:

1. It exposes the registered driver name.
2. `put` then `get` returns the exact bytes written.
3. An unwritten key reads as absent (`null`).
4. `put` overwrites the whole value, never a partial one.
5. `delete` reports whether the key existed, removes it, and is idempotent.
6. Keys with separators, spaces, and unicode round-trip unchanged.
7. Eight concurrent writes to one key settle on a whole revision; concurrent
   reads never observe mixed bytes.

Optional capabilities live in existing specialized suites: ticket TTL and
multipart behavior are covered by `driver-contract.ts` and
`minio-contract.test.ts`; interruption and corruption injection are covered by
`storage-conformance.test.ts`. They are not waived from the shared contract —
they are additional contract dimensions for drivers that expose them.

## Registered drivers and documented differences

| id | family | driver | differences |
|---|---|---|---|
| `artifact-memory` | artifact-blob | `in-memory` | Local ticket URLs; ticket issue records the object; bytes are process-local. |
| `artifact-s3` | artifact-blob | `s3` | SigV4 presigned URLs; browser transfers bytes; server only signs HEAD/DELETE. |
| `artifact-store-memory` | artifact-bytes | `artifact-store` | Tenant-scoped map with checksums; no ticket surface. |
| `artifact-redis-kv` | artifact-bytes | `redis-kv` | Raw bytes in Redis under a per-run prefix; real leg requires `CRASHLAB_REDIS_URL` / `REDIS_URL`. |
| `artifact-repository-filesystem` | artifact-repository | `filesystem-repository` | Files under `CRASHLAB_ARTIFACT_DIR`; keys hashed to safe file names. |
| `run-memory` | run | `in-memory-runs` | Run records and bytes in memory; `deleteRun` removes attached artifacts. |
| `run-kv` | run | `upstash-kv` | Metadata in KV, bytes in the upload store; the harness encodes payload bytes in metadata. |
| `record-memory` | record | `in-memory-records` | TTL enforced on read; local existence check for conditional writes. |
| `record-redis` | record | `upstash-records` | Redis `EX` and `SET XX`; set ordering normalized by the driver. |
| `token-memory` | token | `in-memory-api-tokens` | SHA-256 hashes only; delete is revocation and the token remains auditable. |

The registry entries themselves carry the same difference strings, so a new
driver cannot be registered without documenting how it differs.

## Adding a driver

1. Add an entry to `STORAGE_DRIVER_REGISTRY` with a stable id, family, name,
   `selectable` flag, and non-empty `differences`.
2. Have the production selector call `assertRegisteredStorageDriver` with the
   driver's family and `name`. An unregistered driver cannot be selected.
3. Add a harness to `driver-conformance.test.ts` that uses the real driver, not
   a copy of its behavior. External backends may use a fake only for the local
   fallback; CI must exercise the real service.
4. Add the difference to this table and run:

   ```bash
   pnpm --dir apps/web exec vitest run src/lib/storage/driver-conformance.test.ts
   pnpm --dir apps/web exec tsc -p tsconfig.json --noEmit
   pnpm --dir apps/web exec tsc -p tsconfig.test.json --noEmit
   ```

The registry test fails when a registered driver has no harness, and selector
assertions fail when a driver is used without registration.
