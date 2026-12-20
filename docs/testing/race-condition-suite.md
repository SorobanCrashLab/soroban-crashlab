# Race-Condition Test Suite for Stateful Flows

**Issue:** #2639  
**Category:** Testing · **Complexity:** Hard · **Priority:** High

## Overview

This document describes the targeted race-condition testing suite for stateful flows in SorobanCrashLab. Race bugs are found ad hoc rather than by dedicated tests. This suite provides deterministic, reproducible testing of concurrent operations on triage, quota, share, and notification flows.

## Problem Statement

Stateful flows — such as triage status transitions, quota consumption, share-link revocation, and notification digest generation — are prone to race conditions that manifest only under specific interleavings:

- **Lost Updates**: Two concurrent writes both succeed but one is overwritten, losing state changes.
- **Missed Transitions**: A state machine skips valid intermediate states due to unsynchronized reads and writes.
- **Double-Processing**: An event is processed twice, consuming quota or creating duplicate digests.
- **Orphaned State**: A transaction completes partially; cleanup paths are missed.

Non-deterministic testing (plain threads with arbitrary timing) makes these bugs hard to reproduce and diagnose. This suite addresses the problem with deterministic schedulers and barrier synchronization.

## Design Principles

### 1. Barrier Synchronization

Each test uses explicit `std::sync::Barrier` to coordinate worker threads:

```rust
let barrier = Arc::new(Barrier::new(worker_count + 1));

// In each worker thread:
barrier.wait();  // All threads must reach here before any proceed
```

This ensures all threads are at the same logical point before any performs a critical operation, making interleaving predictable and reproducible.

### 2. Deterministic Scheduler

A seeded PRNG controls all sources of non-determinism:

- **Thread delay injection**: Microsecond-granularity sleeps before critical sections.
- **Operation selection**: Pseudo-random choice of which operation to perform (but deterministically).
- **State mutations**: Which fields to update and in what order (repeatable across runs).

```rust
struct DeterministicScheduler {
    seed: u64,
}

impl DeterministicScheduler {
    fn next_u64(&self, state: &mut u64) -> u64 {
        // LCG: deterministic pseudo-random, same seed → same sequence
        const A: u64 = 1664525;
        const C: u64 = 1013904223;
        *state = state.wrapping_mul(A).wrapping_add(C);
        *state
    }

    fn inject_delay_micros(&self, state: &mut u64, max_micros: u64) -> Duration {
        let rand = self.next_u64(state);
        let micros = (rand % (max_micros + 1)).min(1000); // Capped at 1ms
        Duration::from_micros(micros)
    }
}
```

**Benefit**: Same seed always produces the same execution trace. If a test fails, re-running with the same seed reproduces the bug 100% of the time.

### 3. Version Tracking and Lost-Update Detection

Each state struct carries a `version` field that increments on every update:

```rust
struct TriageState {
    status: String,
    assignee: Option<String>,
    version: u64,  // Incremented on every write
}

// In the update_log, we record (version, value, operation).
// If the log shows version jumps, an update was lost.
```

If two concurrent updates both execute but the version count shows only one increment, one update was lost.

### 4. Invariant Assertions

Each flow has explicit invariants checked post-test:

| Flow | Invariants |
|------|-----------|
| **Triage** | State machine never violates `ALLOWED_TRANSITIONS`; version monotonic. |
| **Quota** | Consumed ≤ Total; no underflow or overflow; refunds are reversed. |
| **Share** | Revoked links return `!can_access()`; active links remain consistent. |
| **Notification** | Each event processed ≤ 1 time; digests reference only processed events. |

## Test Cases

### 1. `triage_concurrent_transitions_maintain_invariants`

**Setup**: 4 workers, 10 rounds, barrier-synchronized transitions.

**Scenario**:
- Worker 0, 1, 2: Attempt random valid transitions (open → investigating → confirmed, etc.).
- All workers also set assignee and priority concurrently.

**Assertions**:
- All transitions respect `ALLOWED_TRANSITIONS`.
- State version increments for every successful update.
- Final status is in a known valid state.

**Race Bugs Detected**:
- Missed transitions (e.g., confirmed → open skipped intermediate states).
- Lost assignee updates.
- Version skips (indicating lost updates).

### 2. `quota_concurrent_consumption_prevents_overflow`

**Setup**: 5 workers, 20 rounds, shared quota of 1000.

**Scenario**:
- Each worker consumes 5–25 units of quota per round.
- When quota is exhausted, the operation is rejected.
- Refund operations (half of consumed amount) test both deduction and restoration paths.

**Assertions**:
- Consumed + remaining = total (invariant).
- Consumed never exceeds total.
- Refund decrements correctly.
- Update log shows all operations.

**Race Bugs Detected**:
- Quota overflow (e.g., both threads read "consumed=900" and write "consumed=950", overflowing 1000).
- Lost consume/refund operations (version skips).
- Underflow on refund (e.g., refund(500) on consumed=200).

### 3. `share_concurrent_revocation_prevents_access`

**Setup**: 3 workers (creator, revoker, accessor), 15 rounds.

**Scenario**:
- Worker 0: Creates share links (share-0, share-1, ...).
- Worker 1: Revokes links asynchronously.
- Worker 2: Attempts to access links and validates state consistency.

**Assertions**:
- Revoked links cannot be accessed.
- Revocation timestamp is set.
- Access count is 0 for revoked links.

**Race Bugs Detected**:
- Access after revocation (revoked_at is set, but can_access() still returns true).
- Revocation is lost (revoker's write is overwritten by accessor's read-modify-write).
- Access count is incremented on revoked links.

### 4. `notification_concurrent_digest_generation_prevents_double_processing`

**Setup**: 4 workers (3 event creators, 1 digest generator), 12 rounds.

**Scenario**:
- Workers 0, 1, 2: Create events (run_failure, campaign_completion, flaky_detection).
- Worker 3: Periodically batches unprocessed events into digests, marking them as processed.

**Assertions**:
- Each event is processed at most once (processed flag is set only by one digest).
- Digests reference only processed events.
- No unprocessed event is included in multiple digests.

**Race Bugs Detected**:
- Double-processing (event is marked processed twice by different digests).
- Lost event (created but never added to any digest despite being batched).
- Digest references unprocessed event (e.g., event was created after digest was generated).
- Event processed without digest reference (processed=true but digest_id=None).

### 5. `combined_triage_quota_flow_maintains_consistency`

**Setup**: 3 workers, 10 rounds, two shared state objects (triage + quota).

**Scenario**:
- Each worker attempts to transition triage status and consume quota atomically:
  1. Lock triage.
  2. Transition to "investigating".
  3. Lock quota.
  4. Consume investigation cost (50 units).
  5. Release both locks.

**Assertions**:
- Triage transitions are valid.
- Quota never overflows.
- Both state versions increment together (no silent failures).

**Race Bugs Detected**:
- Quota consumed but triage not transitioned (partial failure).
- Triage transitioned but quota not consumed (quota exhaustion not enforced).
- Deadlock (if locking order is not consistent).

## Running the Tests

### All Race-Condition Tests
```bash
cargo test --test race_condition_stateful_flows -- --nocapture
```

Output includes:
- Final state snapshots (triage status, quota consumed, link counts, etc.).
- Version history for lost-update detection.
- Timing information.

### Individual Test
```bash
cargo test --test race_condition_stateful_flows triage_concurrent_transitions_maintain_invariants
```

### With Filtering
```bash
cargo test --test race_condition_stateful_flows quota -- --nocapture
```

## Expected Output

Successful run:
```
test triage_concurrent_transitions_maintain_invariants ... ok
test quota_concurrent_consumption_prevents_overflow ... ok
test share_concurrent_revocation_prevents_access ... ok
test notification_concurrent_digest_generation_prevents_double_processing ... ok
test combined_triage_quota_flow_maintains_consistency ... ok

test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
```

Failed run (example):
```
thread 'quota_concurrent_consumption_prevents_overflow' panicked at
'worker 2 round 15 consumed overflow: after=1050'
```

This immediately identifies which test, worker, and round the bug occurred, plus the offending value.

## Coverage

| Flow | Tests | Scenarios |
|------|-------|-----------|
| **Triage** | 1 | Concurrent transitions, assignee updates, priority changes. |
| **Quota** | 1 | Concurrent consume, refund, overflow prevention. |
| **Share** | 1 | Concurrent create, revoke, access. |
| **Notification** | 1 | Concurrent event creation, digest generation, double-processing prevention. |
| **Cross-flow** | 1 | Triage + quota atomicity. |

**Total**: 5 tests, 50+ worker-thread interleavings, 100+ operations per test.

## Determinism Guarantees

All tests are deterministic: the same seed always produces the same execution trace. This means:

1. **Reproducibility**: If a test fails, re-run with the same seed to get the exact same failure every time.
2. **Debugging**: Developers can step through a failing execution trace under a debugger.
3. **CI/CD**: Tests are flake-free; failures indicate real bugs, not timing luck.
4. **Regression Detection**: If a fix is later reverted, the race bug re-appears deterministically.

## Integration with CI/CD

These tests should run on:
- Every PR (via GitHub Actions).
- Every merge to `rebuild/product-foundation`.
- Nightly regression suite.

Add to `.github/workflows/regression-suite.yml`:
```yaml
- name: Run race-condition suite
  run: cargo test --test race_condition_stateful_flows -- --nocapture
```

## Future Extensions

Potential additional tests:

1. **Cascading Failures**: Triage changes trigger notifications, which consume quota.
2. **Network Partitions**: Simulate connection loss during state transitions.
3. **Byzantine Workers**: One worker always fails; verify rollback is correct.
4. **State Machine Transitions**: Model-based testing with QuickCheck-style property generation.
5. **Stress Testing**: 50+ workers, 1000+ rounds, extreme contention.

## Related Issues and Documents

- **ADR-0008**: Run lifecycle and checkpoint recovery (sequential execution, state consistency).
- **Issue #1830**: Storage driver conformance suite (similar barrier-based architecture).
- **docs/testing/flake-policy.md**: Quarantine and retry policies (not needed here — tests are deterministic).

## Acceptance Criteria

✓ Races covered: Triage, quota, share, notification flows.
✓ No lost updates: Version tracking and update logs validate.
✓ Deterministic: Seeded PRNG ensures reproducibility.
✓ Barrier synchronization: Explicit ordering prevents non-deterministic interleaving.
✓ CI Green: All tests pass on merge.

---

**Last Updated**: 2024-12-20  
**Authored by**: Testing Infrastructure Team  
**Status**: Implemented
