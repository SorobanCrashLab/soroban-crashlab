# Developer Guide: Race-Condition Testing

## Quick Start

### Run All Race-Condition Tests

```bash
cargo test --test race_condition_stateful_flows -- --nocapture
```

The `--nocapture` flag shows `println!` output from tests, useful for observing state snapshots.

### Run a Specific Test

```bash
cargo test --test race_condition_stateful_flows triage_concurrent_transitions_maintain_invariants -- --nocapture
```

### Filter by Category

```bash
# All triage tests
cargo test --test race_condition_stateful_flows triage -- --nocapture

# All quota tests
cargo test --test race_condition_stateful_flows quota -- --nocapture

# High-contention stress tests
cargo test --test race_condition_stateful_flows stress -- --nocapture

# Edge-case tests
cargo test --test race_condition_stateful_flows edge -- --nocapture
```

## Understanding Test Output

### Successful Run

```
test triage_concurrent_transitions_maintain_invariants ... ok
  Final triage state: status=investigating, version=120, assignee=Some("worker-2")

test quota_concurrent_consumption_prevents_overflow ... ok
  Final quota: total=1000, consumed=750, remaining=250, updates=85

test share_concurrent_revocation_prevents_access ... ok
  Final share state: total_links=15, active=3, version=42

test notification_concurrent_digest_generation_prevents_double_processing ... ok
  Final notification state: events=89, digests=12, version=101

test triage_high_contention_stress_maintains_invariants ... ok
  Stress test completed: 2048 updates on 10 workers in 50 rounds

test result: ok. 10 passed; 0 failed; 0 ignored
```

Each test prints:
- **State snapshot**: Current values of key fields (status, consumed, links, etc.).
- **Version**: The update counter (should be > 0 for all tests).
- **Counts**: Worker counts, round numbers, operation counts.

### Failed Run

```
thread 'quota_concurrent_consumption_prevents_overflow' panicked at
'worker 2 round 15 consumed overflow: after=1050'
```

Information provided:
- **Test name**: Which test failed.
- **Thread name**: Which worker detected the issue.
- **Round**: Which iteration of the barrier loop.
- **Error message**: What invariant was violated (e.g., "consumed overflow").
- **Value**: The offending value (1050 exceeds the quota of 1000).

## Debugging a Failed Test

### 1. Reproduce Exactly

Race bugs are deterministic in this suite. To reproduce the exact failure:

```bash
# Same seed = same execution trace
cargo test --test race_condition_stateful_flows quota -- --nocapture
```

The test uses a seeded PRNG:
```rust
let scheduler = DeterministicScheduler::new(0xDEADBEEF);  // Fixed seed
```

Re-running always produces the same execution order and delays.

### 2. Inspect the State Snapshot

When a test fails, the panic message includes the failing state. For example:

```
worker 2 round 15 consumed overflow: after=1050
```

Add a temporary debug print to capture more context:

```rust
// In quota_concurrent_consumption_prevents_overflow, before the assertion:
println!("DEBUG: worker={}, round={}, consumed={}, total={}, after={}",
    worker_id, round, quota_guard.consumed, quota_guard.total, after);
assert!(after <= initial_quota, "...");
```

Re-run with `--nocapture` to see the debug output:

```bash
cargo test --test race_condition_stateful_flows quota -- --nocapture 2>&1 | grep DEBUG
```

### 3. Enable Logging

Set `RUST_LOG` to get more detail:

```bash
RUST_LOG=debug cargo test --test race_condition_stateful_flows quota -- --nocapture
```

(The test suite currently doesn't use logging, but you can add it.)

### 4. Step Through Under a Debugger

Use `rust-gdb` or `lldb` to set breakpoints:

```bash
rust-gdb --args cargo test --test race_condition_stateful_flows quota -- --nocapture --test-threads=1
```

Inside gdb:
```
(gdb) break race_condition_stateful_flows.rs:XXX
(gdb) run
(gdb) info threads
(gdb) thread 2
(gdb) print state_guard
(gdb) next
```

Using `--test-threads=1` forces single-threaded execution (all workers still run, but sequentially).

## Test Anatomy

Each test follows this structure:

```rust
#[test]
fn test_name() {
    // 1. Setup: shared state, barrier, scheduler, workers
    let shared_state = Arc::new(Mutex::new(StateStruct::new()));
    let worker_count = 4;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(SEED);

    let mut handles = vec![];

    // 2. Spawn workers
    for worker_id in 0..worker_count {
        let state = Arc::clone(&shared_state);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();

        let handle = thread::spawn(move || {
            // 3. Worker loop: barrier → delay → operation → lock → update
            for round in 0..NUM_ROUNDS {
                barrier.wait();  // Synchronization point
                let delay = scheduler.inject_delay_micros(&mut rng, MAX_DELAY);
                thread::sleep(delay);

                let mut state_guard = state.lock().unwrap();
                // Perform operation (transition, consume, create, etc.)
                state_guard.some_operation();
                drop(state_guard);  // Release lock
            }
        });

        handles.push(handle);
    }

    // 4. Main thread: advance barriers and collect results
    for _ in 0..NUM_ROUNDS {
        barrier.wait();
        thread::sleep(Duration::from_millis(COLLECTION_DELAY));
    }

    // 5. Wait for all workers
    for handle in handles {
        handle.join().unwrap();
    }

    // 6. Validation: assert invariants on final state
    let final_state = shared_state.lock().unwrap();
    assert!(final_state.version > 0, "Must have been updated");
    assert!(/* invariant */, "Invariant violation");
    println!("Final state: {:?}", final_state);
}
```

## Extending the Test Suite

### Add a New Stateful Flow Test

1. **Define the state struct** with version tracking:
   ```rust
   #[derive(Clone, Debug)]
   struct MyFlowState {
       field1: String,
       field2: u64,
       version: u64,
   }

   impl MyFlowState {
       fn new() -> Self { /* ... */ }
       fn operation1(&mut self) { self.version += 1; /* ... */ }
   }
   ```

2. **Create the test function**:
   ```rust
   #[test]
   fn my_flow_concurrent_operations() {
       let shared_state = Arc::new(Mutex::new(MyFlowState::new()));
       let worker_count = 4;
       let barrier = Arc::new(Barrier::new(worker_count + 1));
       let scheduler = DeterministicScheduler::new(0x12345678);

       // Spawn workers
       let mut handles = vec![];
       for worker_id in 0..worker_count {
           let state = Arc::clone(&shared_state);
           let barrier = Arc::clone(&barrier);
           let scheduler = scheduler.clone();
           let mut rng = /* initial seed */;

           let handle = thread::spawn(move || {
               for round in 0..10 {
                   barrier.wait();
                   thread::sleep(scheduler.inject_delay_micros(&mut rng, 50));

                   let mut guard = state.lock().unwrap();
                   guard.operation1();
                   drop(guard);
               }
           });
           handles.push(handle);
       }

       // Advance barriers
       for _ in 0..10 {
           barrier.wait();
       }

       // Wait and validate
       for handle in handles { handle.join().unwrap(); }
       let final_state = shared_state.lock().unwrap();
       assert!(final_state.version > 0);
   }
   ```

3. **Run your test**:
   ```bash
   cargo test --test race_condition_stateful_flows my_flow -- --nocapture
   ```

### Add a Stress Variant

Stress variants use more workers and rounds with minimal delays:

```rust
#[test]
fn my_flow_stress_extreme_contention() {
    let shared_state = Arc::new(Mutex::new(MyFlowState::new()));
    let worker_count = 20;  // More workers
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0xFFFFFFFF);

    // ... (same structure, but no sleep in workers, more rounds)
}
```

### Add an Edge-Case Test

Edge-case tests verify behavior at boundaries:

```rust
#[test]
fn my_flow_edge_case_empty_state() {
    let shared_state = Arc::new(Mutex::new(MyFlowState::new()));
    // Create a state with zero or maximum values

    let barrier = Arc::new(Barrier::new(2 + 1));  // Minimal workers
    let scheduler = DeterministicScheduler::new(0xABCDEF00);

    // ... test that edge cases don't crash or violate invariants
}
```

## CI Integration

Add to `.github/workflows/regression-suite.yml`:

```yaml
- name: Run race-condition suite
  run: |
    cargo test --test race_condition_stateful_flows -- --nocapture
  timeout-minutes: 10
```

This ensures:
- Tests run on every PR.
- Failures block merges.
- Results are logged for each PR.

## Performance Notes

**Expected runtime**: ~5–10 seconds total (100 tests × 50ms barrier iterations).

If tests are slow:
- Reduce barrier iterations (`NUM_ROUNDS`).
- Remove sleep from stress tests (increase contention).
- Use `cargo test -- --test-threads=N` to parallelize test execution.

## Common Issues

### Test Hangs or Deadlocks

**Cause**: Barrier count mismatch (e.g., created with `worker_count=4` but only 3 workers spawn).

**Fix**: Verify barrier initialization:
```rust
let barrier = Arc::new(Barrier::new(worker_count + 1));  // +1 for main thread
```

### Non-Deterministic Failure (passes sometimes, fails sometimes)

**Cause**: PRNG seed was not fixed, or non-deterministic system calls are used.

**Fix**: Ensure all sources of randomness use the `DeterministicScheduler`:
```rust
let scheduler = DeterministicScheduler::new(42);  // Fixed seed
let mut rng = 0xDEADBEEFu64;  // Fixed initial state
// Use scheduler.next_u64(&mut rng) for all randomness
```

### Assertion Failure on Latest Stable Rust

**Cause**: Rust version mismatch (tests assume Rust 1.95+).

**Fix**: Check `rust-toolchain.toml` and update:
```bash
rustup update
cargo test --test race_condition_stateful_flows
```

## Related Documentation

- **[race-condition-suite.md](race-condition-suite.md)**: Design and test cases.
- **[flake-policy.md](flake-policy.md)**: Quarantine and retry strategies (not needed here).
- **[storage-conformance.md](#)**: Similar barrier-based conformance suite.
- **[ADR-0008](../adr/0008-run-lifecycle-and-checkpoint-recovery.md)**: State consistency.

## Questions?

Refer to the test module documentation in `contracts/crashlab-core/tests/race_condition_stateful_flows.rs` or file an issue.

---

**Last Updated**: 2024-12-20  
**Version**: 1.0
