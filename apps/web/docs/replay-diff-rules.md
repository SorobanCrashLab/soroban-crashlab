# Replay diff comparison rules

`src/lib/replay-diff` compares two replay snapshots field by field. Running the
same seed twice produces identical contract state, but the diagnostics recorded
alongside that state — timings, fees, trace ids, wall-clock timestamps — differ
on every run. Comparing them produced false diffs for equivalent replays.

## Canonical comparison set

Every ledger entry payload is reduced to a **canonical view** before diffing:
object keys listed in the active rule set's `excludedFields` are removed at any
nesting depth (arrays are traversed but keep their order). Everything else —
ledger keys, entry types, change types and every non-excluded payload field —
is compared exactly as before.

## Versioned rules

| Constant | Value | Meaning |
| --- | --- | --- |
| `REPLAY_DIFF_RULES_VERSION` | `1` | Version of the rules applied when no custom rules are passed |
| `DEFAULT_DIFF_RULES.version` | `1` | Stamped into `DiffResult.metadata.rulesVersion` |
| `DEFAULT_DIFF_RULES.excludedFields` | `VOLATILE_DIAGNOSTIC_FIELDS` | Stamped into `DiffResult.metadata.excludedFields` |

`VOLATILE_DIAGNOSTIC_FIELDS` (rules v1):

- **Timing**: `durationMs`, `executionTimeMs`, `elapsedMs`, `latencyMs`, `cpuMs`, `wallClockMs`, `diffTimeMs`
- **Cost / resources**: `fee`, `minResourceFee`, `cost`, `gasUsed`, `cpuInstructions`, `memoryBytes`
- **Run metadata / tracing**: `timestamp`, `measuredAt`, `recordedAt`, `generatedAt`, `traceId`, `spanId`

**Bump `REPLAY_DIFF_RULES_VERSION`** whenever a field is added to or removed
from the exclusion set, or the comparison semantics change. Every diff result
records the version and the exact exclusion list it was produced with, so a
stored diff can always be interpreted against the rules that created it.

Callers that need a different set (for example a contract that genuinely stores
a field named `timestamp`) pass explicit `DiffRules` to `diffLedgerSnapshots`,
`canonicalizeValue` or `areSnapshotsEquivalent`.

## Behaviour

- Equivalent replays → every operation is `unchanged`; `hasDifferences()` is
  `false` and `areSnapshotsEquivalent()` is `true`.
- Meaningful state changes → still reported as `added` / `removed` / `changed`
  with `fieldDiffs`, even when volatile fields also changed.
- Volatile keys are stripped from `before`/`after` values in the diff output,
  including `added` and `removed` entries.
- A change in `entryType` (not only `changeType` or payload) is a meaningful
  change and is reported as `changed`.
- `ReplayDiffViewer` shows the rules version and the number of ignored volatile
  fields in its footer (the full list is in the tooltip).

Rules are pure functions with no I/O; tests live in `replay-diff.test.ts`.
