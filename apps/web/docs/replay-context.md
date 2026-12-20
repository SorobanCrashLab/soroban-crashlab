# Host-backed replay context

A replay is only a reproduction if it re-executes the contract against the same
artifact and ledger snapshot that produced the crash. `src/lib/replay/environment.ts`
adds context validation and host-backed execution for bundles written with
schema 3 (`REPLAY_CONTEXT_SCHEMA_VERSION`).

## Bundle context

A schema-3 replay bundle records:

```json
{
  "schema": 3,
  "seed": { "id": 42, "payload": [1, 2, 3, 4] },
  "signature": { "category": "state", "signature_hash": "…" },
  "context": {
    "artifact": { "wasmHash": "sha256:…", "contractId": "…" },
    "ledger": { "ledgerRoot": "sha256:…", "entryCount": 3 }
  }
}
```

Schema-2 bundles (written before this change) carry `environment: null` and no
artifact/ledger reference. They are rejected with a structured
`legacy-bundle` error and told to re-export — they are never silently
reclassified.

## Validation order

`validateReplayContext(bundle, hostContext)` returns a discriminated result.
Checks run in a fixed order so the caller always sees the most actionable error:

1. `legacy-bundle` — schema missing or `< REPLAY_CONTEXT_SCHEMA_VERSION`.
2. `context-invalid` — missing/malformed `context`, artifact hash, ledger root,
   entry count, seed or recorded signature.
3. `artifact-changed` — `artifact.wasmHash` differs from the host
   (`field: "artifact.wasmHash"`, with `expected`/`actual`).
4. `ledger-changed` — ledger root or entry count differs from the host
   (`field: "ledger.ledgerRoot"` or `"ledger.entryCount"`, with
   `expected`/`actual`).

Every error carries `code`, `field?`, `expected?`, `actual?`, `message` and
`guidance`. `describeReplayContextError()` in `failure.ts` maps it onto the
shared `ReplayFailure` shape (`legacy-bundle`, `context-invalid`,
`artifact-changed`, `ledger-changed`), all non-retryable until the artifact or
ledger is restored or the bundle is re-exported.

## Re-execution

`replayAgainstContext(bundle, host)` validates the context, then calls
`host.execute({ seed, artifact, ledger })`. The signature returned to the
caller is always the host's recomputation; the signature stored in the bundle is
only the comparison target. A bundle whose stored bytes were edited therefore
reports `matched: false` rather than being treated as a reproduction.

After execution, the host-reported artifact hash and ledger root are checked
again. A host whose runtime inputs drift from its pre-flight context returns a
structured `artifact-changed` or `ledger-changed` error instead of a comparison
result. Pre-flight mismatches (`artifact-changed`, `ledger-changed`,
`legacy-bundle`) still prevent execution entirely.

## Tests

`environment.test.ts` uses a deterministic reference host derived from the
artifact hash, ledger root and seed bytes to cover replay equivalence
(same inputs → same signature), tamper detection, changed artifact, changed
ledger and legacy bundles, including mismatches reported by the host after it
executes. `contracts/crashlab-core/tests/wasm_execution.rs` also re-executes a
content-pinned real WASM artifact and compares the complete structured host
diagnostics. The regression workflow runs that replay on pinned Rust 1.97.1 on
Linux and macOS.
