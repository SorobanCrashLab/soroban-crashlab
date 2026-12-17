# Notification store concurrency contract

Issue #2560 replaces last-write-wins notification mutations with optimistic
concurrency. Every mutation carries the version of the record or the revision
of the collection it observed. A writer that acts on stale state receives a
conflict instead of silently overwriting another writer.

## Sources of truth

- `apps/web/src/lib/store/optimistic-concurrency.ts` defines `VersionedRecord`,
  `VersionedCollection`, `StoreConflictError`, `STORE_CONFLICT_CODE`, and the
  `compareAndSwapRecord` / `compareAndSwapCollection` helpers.
- `apps/web/src/lib/store/notificationStore.tsx` applies CAS semantics to every
  notification mutation and exposes `revision`, `conflict`, `retryConflict`,
  and `clearConflict` on the context.
- `apps/web/src/lib/store/notificationStore.test.tsx` covers stale writes,
  retry, and the absence of silent overwrites.
- `apps/web/src/components/NotificationCenter.tsx` implements the conflict UI
  contract.

## Version and revision fields

- Each `Notification` has a numeric `version`, starting at `1` when added.
- Mutating one notification increments that notification's `version` by exactly
  one.
- The collection exposed by the provider has a numeric `revision`, starting at
  `0`. Any successful mutation increments it by exactly one.
- Single-record mutations (`markAsRead`, `archive`, `snooze`,
  `deleteNotification`) require the caller's observed `expectedVersion`.
- Collection mutations (`addNotification`, `markAllAsRead`, `mute`, `unmute`)
  require the caller's observed `expectedRevision`.
- CAS helpers throw if an update changes a record without incrementing its
  version; this keeps version discipline enforceable in tests.

## Conflict contract

A stale mutation returns `{ ok: false, error, revision }` and does not change
state. `error` is a `StoreConflictError` with:

| field | meaning |
|---|---|
| `code` | Always `STORE_CONFLICT` |
| `resourceId` | Notification id, or `collection` for whole-collection writes |
| `expectedVersion` | Version/revision the caller passed in |
| `actualVersion` | Current version/revision, or `-1` when the record was deleted |
| `message` | Human-readable summary |
| `retryable` | Always `true` |

The store also sets `conflict` to `{ operation, view }`, where `view` is the
serializable form produced by `toStoreConflictView`. `retryConflict()` re-runs
the pending mutation against current versions/revisions; `clearConflict()`
drops it.

## UI contract

`NotificationCenter` renders a `role="alert"` banner whenever `conflict` is
set. The banner shows `conflict.view.message` and exposes two controls:

- **Retry** calls `retryConflict()`. A successful retry clears the banner; a
  new conflict replaces it.
- **Dismiss** calls `clearConflict()` and discards the pending mutation.

No mutation is retried automatically. The user chooses retry after seeing the
conflict, so a stale client cannot silently overwrite newer state.

## Tests

```bash
pnpm --dir apps/web exec vitest run src/lib/store/notificationStore.test.tsx
```
