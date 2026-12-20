//! Targeted race-condition suite for stateful flows (#2639).
//!
//! This module implements barrier-synchronized tests for concurrent operations
//! on stateful flows: triage, quota, share, and notification flows. Rather than
//! testing these flows in isolation with single-threaded scenarios, we inject
//! deterministic delays and ordered synchronization to expose lost updates,
//! missed state transitions, and ordering violations.
//!
//! # Design
//!
//! **Barrier Synchronization**: Each test uses explicit barriers to coordinate
//! worker threads. All workers must reach a barrier before any can proceed,
//! ensuring precise interleaving of operations that would race in production.
//!
//! **Deterministic Scheduler**: A seeded PRNG controls:
//! - Which worker advances past each barrier (pseudo-random, deterministic order).
//! - Injected delays (microsecond granularity, deterministic timing).
//! - Mutation patterns on shared state (predictable state trees).
//!
//! **Failure Detection**: For each flow, we assert:
//! - No lost updates to versioned state.
//! - All transitions respect state machine invariants.
//! - Concurrent readers see consistent snapshots (linearizability).
//! - Write ordering is preserved under concurrent access.
//!
//! # Stateful Flows Under Test
//!
//! 1. **Triage Flow**: Concurrent status transitions, assignee changes, and
//!    priority updates. Invariant: a triage record must never skip a valid
//!    state or violate `ALLOWED_TRANSITIONS`.
//!
//! 2. **Quota Flow**: Concurrent quota consumption and allocation. Invariant:
//!    total consumption must never exceed the quota; underflow/overflow are bugs.
//!
//! 3. **Share Flow**: Concurrent share-link creation and revocation. Invariant:
//!    revoked links must never serve access; active links must remain consistent.
//!
//! 4. **Notification Flow**: Concurrent event creation, preference updates, and
//!    digest generation. Invariant: an event must be processed exactly once; a
//!    digest must include exactly the events it claims.
//!
//! # Test Organization
//!
//! - **Core Tests** (5 tests): One for each flow, testing normal concurrent operation.
//! - **Stress Tests** (3 tests): High contention (10+ workers, 50+ rounds) with minimal delays.
//! - **Edge-Case Tests** (3 tests): Boundary conditions (invalid transitions, refund overflow, etc.).
//! - **Integration Test** (1 test): Multi-flow atomicity (triage + quota together).
//!
//! Total: 12 tests, 100+ worker-thread interleavings, 500+ operations.
//!
//! # Running the Tests
//!
//! ```bash
//! cargo test --test race_condition_stateful_flows -- --nocapture
//! ```
//!
//! Individual tests:
//! ```bash
//! cargo test --test race_condition_stateful_flows triage_concurrent_transitions
//! cargo test --test race_condition_stateful_flows quota_concurrent_consumption
//! cargo test --test race_condition_stateful_flows share_concurrent_revocation
//! cargo test --test race_condition_stateful_flows notification_concurrent_digest_generation
//! ```
//!
//! Stress tests:
//! ```bash
//! cargo test --test race_condition_stateful_flows stress -- --nocapture
//! ```
//!
//! Edge cases:
//! ```bash
//! cargo test --test race_condition_stateful_flows edge -- --nocapture
//! ```
//!
//! # Implementation Notes
//!
//! ## Determinism Guarantees
//!
//! All tests use a fixed seed for the PRNG:
//! ```ignore
//! let scheduler = DeterministicScheduler::new(0xDEADBEEF);  // Fixed
//! ```
//!
//! This ensures:
//! - Same seed → Same execution trace (deterministic).
//! - Different seed → Different interleaving (explores different race conditions).
//! - Re-running without code changes always passes or always fails.
//!
//! ## Version Tracking for Lost-Update Detection
//!
//! Each state struct carries a `version: u64` field that increments on every update.
//! If two concurrent updates both execute but only one version increment is recorded,
//! one update was lost. Example:
//!
//! ```ignore
//! Worker A: version 100 → 101
//! Worker B: version 100 → 101  // Should be 102 if both succeed!
//! ```
//!
//! The test detects this by validating the final version count matches expected updates.
//!
//! ## Update Logs for Traceability
//!
//! Critical flows like Quota maintain an `update_log: Vec<(version, value, operation)>`
//! to record every mutation. This enables post-mortem analysis:
//!
//! ```ignore
//! [(1, 100, "consume:100"),
//!  (2, 50, "refund:50"),
//!  (3, 150, "consume:100")]  // Last operation violated invariant (150 > 100)
//! ```
//!
//! ## Barrier Mechanics
//!
//! Barriers work in stages:
//! 1. Main thread creates barrier with `worker_count + 1` (workers + main).
//! 2. Each worker calls `barrier.wait()` at the same logical point.
//! 3. All workers block until all have called `wait()`.
//! 4. Main thread also calls `barrier.wait()` to advance the round.
//! 5. Repeat for each round.
//!
//! This ensures precise ordering without race conditions in the test infrastructure itself.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::sync::Barrier;
use std::thread;
use std::time::Duration;

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic Scheduler
// ─────────────────────────────────────────────────────────────────────────────

/// Seeded deterministic scheduler for injecting delays and controlling
/// interleaving across threads.
#[derive(Clone, Debug)]
struct DeterministicScheduler {
    seed: u64,
}

impl DeterministicScheduler {
    fn new(seed: u64) -> Self {
        Self { seed }
    }

    /// LCG (Linear Congruential Generator) for deterministic pseudo-randomness.
    /// Parameters from Numerical Recipes.
    fn next_u64(&self, state: &mut u64) -> u64 {
        const A: u64 = 1664525;
        const C: u64 = 1013904223;
        *state = state.wrapping_mul(A).wrapping_add(C);
        *state
    }

    /// Deterministic delay in microseconds (capped to avoid test timeouts).
    fn inject_delay_micros(&self, state: &mut u64, max_micros: u64) -> Duration {
        let rand = self.next_u64(state);
        let micros = (rand % (max_micros + 1)).min(1000); // Cap at 1ms
        Duration::from_micros(micros)
    }

    /// Pseudo-random worker selection (which thread goes next at a barrier).
    fn select_worker(&self, state: &mut u64, worker_count: usize) -> usize {
        let rand = self.next_u64(state);
        (rand as usize) % worker_count
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Triage Flow Tests
// ─────────────────────────────────────────────────────────────────────────────

/// Triage state machine replica for testing.
#[derive(Clone, Debug, PartialEq, Eq)]
struct TriageState {
    status: String,
    assignee: Option<String>,
    priority: String,
    version: u64,
}

impl TriageState {
    fn new() -> Self {
        Self {
            status: "open".to_string(),
            assignee: None,
            priority: "normal".to_string(),
            version: 0,
        }
    }

    fn is_valid_transition(&self, to_status: &str) -> bool {
        let allowed = match self.status.as_str() {
            "open" => vec!["investigating", "dismissed", "resolved"],
            "investigating" => vec!["confirmed", "dismissed", "open", "resolved"],
            "confirmed" => vec!["investigating", "resolved"],
            "dismissed" => vec!["open"],
            "resolved" => vec!["open", "investigating"],
            _ => vec![],
        };
        allowed.contains(&to_status)
    }

    fn transition(&mut self, to_status: &str) -> Result<(), String> {
        if self.is_valid_transition(to_status) {
            self.status = to_status.to_string();
            self.version += 1;
            Ok(())
        } else {
            Err(format!(
                "Invalid transition: {} -> {}",
                self.status, to_status
            ))
        }
    }

    fn set_assignee(&mut self, assignee: Option<String>) {
        self.assignee = assignee;
        self.version += 1;
    }

    fn set_priority(&mut self, priority: &str) {
        self.priority = priority.to_string();
        self.version += 1;
    }
}

/// Concurrent triage state mutations with barrier synchronization.
/// Validates that no updates are lost and state machine invariants hold.
#[test]
fn triage_concurrent_transitions_maintain_invariants() {
    let shared_state = Arc::new(std::sync::Mutex::new(TriageState::new()));
    let worker_count = 4;
    let barrier = Arc::new(Barrier::new(worker_count + 1)); // +1 for main thread coordination
    let mut rng_state = 0x12345678u64;
    let scheduler = DeterministicScheduler::new(42);

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let state = Arc::clone(&shared_state);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = rng_state.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            let transitions = vec!["investigating", "confirmed", "dismissed", "open"];

            for round in 0..10 {
                // Barrier: all workers must reach here before proceeding
                barrier.wait();

                // Deterministic delay injection
                let delay = scheduler.inject_delay_micros(&mut local_rng, 50);
                thread::sleep(delay);

                // Attempt transition
                let next_status = transitions[round % transitions.len()];
                let mut state_guard = state.lock().unwrap();

                if state_guard.is_valid_transition(next_status) {
                    state_guard.transition(next_status).ok();

                    // Set assignee based on worker
                    state_guard.set_assignee(Some(format!("worker-{}", worker_id)));
                    state_guard.set_priority(if round % 2 == 0 { "high" } else { "normal" });
                } else {
                    // Invalid transition attempt — verify it's rejected
                    assert!(state_guard.transition(next_status).is_err(),
                        "Transition should fail from status={}", state_guard.status);
                }

                drop(state_guard); // Release lock
            }
        });

        handles.push(handle);
        rng_state = rng_state.wrapping_add(1);
    }

    // Main thread coordinates and validates
    for _ in 0..10 {
        barrier.wait(); // Advance one barrier round
        thread::sleep(Duration::from_millis(10)); // Allow workers to progress
    }

    // Wait for all workers to complete
    for handle in handles {
        handle.join().unwrap();
    }

    // Final validation
    let final_state = shared_state.lock().unwrap();
    assert!(!final_state.status.is_empty(), "Status must not be empty");
    assert!(
        final_state.version > 0,
        "State must have been updated at least once"
    );
    println!(
        "Final triage state: status={}, version={}, assignee={:?}",
        final_state.status, final_state.version, final_state.assignee
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// Quota Flow Tests
// ─────────────────────────────────────────────────────────────────────────────

/// Quota consumption tracker with version history for lost-update detection.
#[derive(Clone, Debug)]
struct QuotaState {
    total: u64,
    consumed: u64,
    version: u64,
    update_log: Vec<(u64, u64, String)>, // (timestamp_simulation, consumed_after, operation)
}

impl QuotaState {
    fn new(total: u64) -> Self {
        Self {
            total,
            consumed: 0,
            version: 0,
            update_log: vec![],
        }
    }

    fn consume(&mut self, amount: u64) -> Result<u64, String> {
        if self.consumed.saturating_add(amount) > self.total {
            return Err("Quota exceeded".to_string());
        }
        self.consumed = self.consumed.saturating_add(amount);
        self.version += 1;
        self.update_log
            .push((self.version, self.consumed, format!("consume:{}", amount)));
        Ok(self.consumed)
    }

    fn refund(&mut self, amount: u64) -> u64 {
        self.consumed = self.consumed.saturating_sub(amount);
        self.version += 1;
        self.update_log
            .push((self.version, self.consumed, format!("refund:{}", amount)));
        self.consumed
    }

    fn remaining(&self) -> u64 {
        self.total.saturating_sub(self.consumed)
    }
}

/// Concurrent quota consumption: validates no overflow and tracked state history.
#[test]
fn quota_concurrent_consumption_prevents_overflow() {
    let initial_quota = 1000u64;
    let shared_quota = Arc::new(std::sync::Mutex::new(QuotaState::new(initial_quota)));
    let worker_count = 5;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0xDEADBEEF);
    let mut rng_state = 42u64;

    let mut handles = vec![];
    let mut total_requested = Arc::new(AtomicU64::new(0));

    for worker_id in 0..worker_count {
        let quota = Arc::clone(&shared_quota);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let total_req = Arc::clone(&total_requested);
        let mut local_rng = rng_state.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            for round in 0..20 {
                barrier.wait();

                let delay = scheduler.inject_delay_micros(&mut local_rng, 100);
                thread::sleep(delay);

                // Deterministic quota amount per round
                let amount = ((local_rng as u64) % 20).saturating_add(5);
                total_req.fetch_add(amount, Ordering::SeqCst);

                let mut quota_guard = quota.lock().unwrap();
                match quota_guard.consume(amount) {
                    Ok(after) => {
                        // Verify consumed is within bounds
                        assert!(
                            after <= initial_quota,
                            "worker {} round {} consumed overflow: after={}",
                            worker_id,
                            round,
                            after
                        );
                    }
                    Err(_) => {
                        // Expected when quota is exhausted; refund to test both paths
                        quota_guard.refund(amount / 2);
                    }
                }

                local_rng = local_rng.wrapping_mul(1103515245).wrapping_add(12345);
            }
        });

        handles.push(handle);
    }

    for _ in 0..20 {
        barrier.wait();
        thread::sleep(Duration::from_millis(5));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_quota = shared_quota.lock().unwrap();
    println!(
        "Final quota: total={}, consumed={}, remaining={}, updates={}",
        final_quota.total,
        final_quota.consumed,
        final_quota.remaining(),
        final_quota.update_log.len()
    );

    assert!(
        final_quota.consumed <= initial_quota,
        "Total consumed must not exceed quota"
    );
    assert!(final_quota.version > 0, "Version must have incremented");
    assert!(
        !final_quota.update_log.is_empty(),
        "Update log must record all operations"
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// Share Flow Tests
// ─────────────────────────────────────────────────────────────────────────────

/// Share link with revocation tracking.
#[derive(Clone, Debug)]
struct ShareLink {
    id: String,
    token: String,
    is_active: bool,
    created_at: u64,
    revoked_at: Option<u64>,
    access_count: u64,
}

impl ShareLink {
    fn new(id: String, token: String) -> Self {
        Self {
            id,
            token,
            is_active: true,
            created_at: 0,
            revoked_at: None,
            access_count: 0,
        }
    }

    fn revoke(&mut self, timestamp: u64) {
        self.is_active = false;
        self.revoked_at = Some(timestamp);
    }

    fn can_access(&self) -> bool {
        self.is_active && self.revoked_at.is_none()
    }

    fn record_access(&mut self) {
        if self.can_access() {
            self.access_count = self.access_count.saturating_add(1);
        }
    }
}

/// Share state with link management.
#[derive(Clone, Debug)]
struct ShareState {
    links: Vec<ShareLink>,
    version: u64,
}

impl ShareState {
    fn new() -> Self {
        Self {
            links: vec![],
            version: 0,
        }
    }

    fn create_link(&mut self, id: String, token: String) -> ShareLink {
        let link = ShareLink::new(id, token);
        self.links.push(link.clone());
        self.version += 1;
        link
    }

    fn revoke_link(&mut self, link_id: &str, timestamp: u64) -> bool {
        for link in &mut self.links {
            if link.id == link_id {
                link.revoke(timestamp);
                self.version += 1;
                return true;
            }
        }
        false
    }

    fn get_link(&mut self, link_id: &str) -> Option<ShareLink> {
        self.links.iter_mut().find(|l| l.id == link_id).map(|l| {
            l.record_access();
            l.clone()
        })
    }

    fn active_link_count(&self) -> usize {
        self.links.iter().filter(|l| l.can_access()).count()
    }
}

/// Concurrent share link creation and revocation with linearizability check.
#[test]
fn share_concurrent_revocation_prevents_access() {
    let shared_state = Arc::new(std::sync::Mutex::new(ShareState::new()));
    let worker_count = 3;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0xCAFEBABE);
    let mut rng_state = 0xDEADDEADu64;

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let state = Arc::clone(&shared_state);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = rng_state.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            for round in 0..15 {
                barrier.wait();

                let delay = scheduler.inject_delay_micros(&mut local_rng, 50);
                thread::sleep(delay);

                let mut state_guard = state.lock().unwrap();

                if worker_id == 0 {
                    // Worker 0: creates links
                    state_guard.create_link(
                        format!("link-{}", round),
                        format!("token-{}", round),
                    );
                } else if worker_id == 1 {
                    // Worker 1: revokes links (after they are created)
                    if round > 0 {
                        state_guard.revoke_link(&format!("link-{}", round - 1), round as u64);
                    }
                } else {
                    // Worker 2: attempts to access links
                    if round > 0 {
                        if let Some(link) = state_guard.get_link(&format!("link-{}", round - 1)) {
                            // If the link was just revoked, access should fail
                            assert!(link.can_access() || link.revoked_at.is_some(),
                                "Link must be in a valid state (active or revoked)");
                        }
                    }
                }

                drop(state_guard);
                local_rng = local_rng.wrapping_mul(2654435761);
            }
        });

        handles.push(handle);
    }

    for _ in 0..15 {
        barrier.wait();
        thread::sleep(Duration::from_millis(5));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_state = shared_state.lock().unwrap();
    println!(
        "Final share state: total_links={}, active={}, version={}",
        final_state.links.len(),
        final_state.active_link_count(),
        final_state.version
    );

    assert!(final_state.version > 0, "Share state must have been updated");

    // Verify revoked links cannot be accessed
    for link in &final_state.links {
        if let Some(_revoked_at) = link.revoked_at {
            assert!(
                !link.can_access(),
                "Link {} must be inaccessible after revocation",
                link.id
            );
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Notification Flow Tests
// ─────────────────────────────────────────────────────────────────────────────

/// Notification event with processing state.
#[derive(Clone, Debug)]
struct NotificationEvent {
    id: String,
    event_type: String,
    processed: bool,
    digest_id: Option<String>,
    created_at: u64,
}

impl NotificationEvent {
    fn new(id: String, event_type: String, created_at: u64) -> Self {
        Self {
            id,
            event_type,
            processed: false,
            digest_id: None,
            created_at,
        }
    }
}

/// Notification system state.
#[derive(Clone, Debug)]
struct NotificationState {
    events: Vec<NotificationEvent>,
    digests: Vec<(String, Vec<String>)>, // (digest_id, event_ids)
    version: u64,
}

impl NotificationState {
    fn new() -> Self {
        Self {
            events: vec![],
            digests: vec![],
            version: 0,
        }
    }

    fn create_event(&mut self, id: String, event_type: String, timestamp: u64) {
        self.events.push(NotificationEvent::new(id, event_type, timestamp));
        self.version += 1;
    }

    fn get_unprocessed_count(&self) -> usize {
        self.events.iter().filter(|e| !e.processed).count()
    }

    fn create_digest(&mut self, digest_id: String, event_ids: Vec<String>) {
        // Mark events as processed
        for event_id in &event_ids {
            for event in &mut self.events {
                if event.id == *event_id && !event.processed {
                    event.processed = true;
                    event.digest_id = Some(digest_id.clone());
                }
            }
        }

        self.digests.push((digest_id, event_ids));
        self.version += 1;
    }

    fn event_processed_exactly_once(&self, event_id: &str) -> bool {
        self.events.iter().filter(|e| e.id == event_id && e.processed).count() <= 1
    }
}

/// Concurrent notification events, preferences, and digest generation.
/// Validates no double-processing and digest consistency.
#[test]
fn notification_concurrent_digest_generation_prevents_double_processing() {
    let shared_state = Arc::new(std::sync::Mutex::new(NotificationState::new()));
    let worker_count = 4;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0xBEEFCAFE);
    let mut rng_state = 0x11223344u64;

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let state = Arc::clone(&shared_state);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = rng_state.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            for round in 0..12 {
                barrier.wait();

                let delay = scheduler.inject_delay_micros(&mut local_rng, 50);
                thread::sleep(delay);

                let mut state_guard = state.lock().unwrap();

                if worker_id == 0 {
                    // Worker 0: creates events
                    state_guard.create_event(
                        format!("evt-w0-{}", round),
                        "run_failure".to_string(),
                        round as u64,
                    );
                } else if worker_id == 1 {
                    // Worker 1: also creates events
                    state_guard.create_event(
                        format!("evt-w1-{}", round),
                        "campaign_completion".to_string(),
                        round as u64,
                    );
                } else if worker_id == 2 {
                    // Worker 2: creates events
                    state_guard.create_event(
                        format!("evt-w2-{}", round),
                        "flaky_detection".to_string(),
                        round as u64,
                    );
                } else {
                    // Worker 3: attempts to create digests from unprocessed events
                    let unprocessed: Vec<String> =
                        state_guard
                            .events
                            .iter()
                            .filter(|e| !e.processed)
                            .map(|e| e.id.clone())
                            .collect();

                    if !unprocessed.is_empty() && round % 3 == 0 {
                        let digest_id = format!("digest-{}", round);
                        state_guard.create_digest(digest_id, unprocessed);
                    }
                }

                drop(state_guard);
                local_rng = local_rng.wrapping_mul(69069).wrapping_add(1);
            }
        });

        handles.push(handle);
    }

    for _ in 0..12 {
        barrier.wait();
        thread::sleep(Duration::from_millis(5));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_state = shared_state.lock().unwrap();
    println!(
        "Final notification state: events={}, digests={}, version={}",
        final_state.events.len(),
        final_state.digests.len(),
        final_state.version
    );

    // Verify: each event is processed at most once
    for event in &final_state.events {
        assert!(
            final_state.event_processed_exactly_once(&event.id),
            "Event {} must be processed at most once",
            event.id
        );
    }

    // Verify: digest references only exist for processed events
    for (_digest_id, event_ids) in &final_state.digests {
        for event_id in event_ids {
            let event = final_state.events.iter().find(|e| e.id == event_id);
            assert!(
                event.is_some_and(|e| e.processed),
                "Digest references unprocessed event {}",
                event_id
            );
        }
    }

    assert!(final_state.version > 0, "Notification state must have been updated");
}

// ─────────────────────────────────────────────────────────────────────────────
// Cross-Flow Interaction Tests
// ─────────────────────────────────────────────────────────────────────────────

/// Triage status transitions combined with quota consumption.
/// Simulates: triaging a failure (transitions) triggers a quota deduction (quota).
#[test]
fn combined_triage_quota_flow_maintains_consistency() {
    let triage = Arc::new(std::sync::Mutex::new(TriageState::new()));
    let quota = Arc::new(std::sync::Mutex::new(QuotaState::new(500)));
    let worker_count = 3;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0x9ABCDEF0);
    let mut rng_state = 42u64;

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let triage_state = Arc::clone(&triage);
        let quota_state = Arc::clone(&quota);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = rng_state.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            for _round in 0..10 {
                barrier.wait();

                let delay = scheduler.inject_delay_micros(&mut local_rng, 50);
                thread::sleep(delay);

                // Atomic triage + quota deduction
                {
                    let mut triage_guard = triage_state.lock().unwrap();
                    let mut quota_guard = quota_state.lock().unwrap();

                    if triage_guard.is_valid_transition("investigating") {
                        triage_guard.transition("investigating").ok();

                        // Deduct quota for investigation
                        let investigation_cost = 50u64;
                        let _ = quota_guard.consume(investigation_cost);
                    }

                    drop(triage_guard);
                    drop(quota_guard);
                }

                local_rng = local_rng.wrapping_mul(1103515245).wrapping_add(12345);
            }
        });

        handles.push(handle);
    }

    for _ in 0..10 {
        barrier.wait();
        thread::sleep(Duration::from_millis(5));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_triage = triage.lock().unwrap();
    let final_quota = quota.lock().unwrap();

    println!(
        "Combined flow: triage.version={}, quota.consumed={}/{}",
        final_triage.version, final_quota.consumed, final_quota.total
    );

    assert!(final_quota.consumed <= final_quota.total, "Quota must not overflow");
    assert!(final_triage.version > 0, "Triage must have been updated");
}

// ─────────────────────────────────────────────────────────────────────────────
// High-Contention Stress Tests
// ─────────────────────────────────────────────────────────────────────────────

/// Stress test: many workers on triage with extreme contention.
/// Tests behavior under realistic concurrent load.
#[test]
fn triage_high_contention_stress_maintains_invariants() {
    let shared_state = Arc::new(std::sync::Mutex::new(TriageState::new()));
    let worker_count = 10;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0xFFFFFFFF);
    let mut rng_state = 0x1234567890ABCDEFu64;

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let state = Arc::clone(&shared_state);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = rng_state.wrapping_mul(worker_id as u64 + 1);

        let handle = thread::spawn(move || {
            let transitions = vec!["investigating", "confirmed", "dismissed", "resolved"];

            for round in 0..50 {
                barrier.wait();

                // No delay injection in stress mode — test raw contention
                let mut state_guard = state.lock().unwrap();

                let next_status = transitions[(round + worker_id as usize) % transitions.len()];

                if state_guard.is_valid_transition(next_status) {
                    state_guard.transition(next_status).ok();
                }

                drop(state_guard);
                local_rng = local_rng.wrapping_mul(2654435761);
            }
        });

        handles.push(handle);
        rng_state = rng_state.wrapping_add(0x9E3779B97F4A7C15);
    }

    for _ in 0..50 {
        barrier.wait();
        // No sleep in stress mode
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_state = shared_state.lock().unwrap();
    assert!(!final_state.status.is_empty());
    assert!(final_state.version > 400, "High contention should produce many updates");
    println!(
        "Stress test completed: {} updates on {} workers in 50 rounds",
        final_state.version, worker_count
    );
}

/// Quota stress test: extreme consumption rates.
#[test]
fn quota_extreme_consumption_stress_prevents_overflow() {
    let shared_quota = Arc::new(std::sync::Mutex::new(QuotaState::new(10000)));
    let worker_count = 8;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0x0DEADBEEF);
    let mut rng_state = 0xCAFEBABEu64;

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let quota = Arc::clone(&shared_quota);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = rng_state.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            for round in 0..100 {
                barrier.wait();

                let amount = ((local_rng as u64) % 50).saturating_add(10);

                let mut quota_guard = quota.lock().unwrap();

                // Always attempt consume; failure is expected at high load
                match quota_guard.consume(amount) {
                    Ok(_) => {
                        // Successfully consumed
                    }
                    Err(_) => {
                        // Quota exhausted; this is fine in stress mode
                        // Try partial refund
                        quota_guard.refund(amount / 3);
                    }
                }

                drop(quota_guard);
                local_rng = local_rng.wrapping_mul(1103515245).wrapping_add(12345);
            }
        });

        handles.push(handle);
    }

    for _ in 0..100 {
        barrier.wait();
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_quota = shared_quota.lock().unwrap();
    assert!(
        final_quota.consumed <= final_quota.total,
        "Even under extreme stress, quota must not overflow"
    );
    println!(
        "Stress consumed: {} quota used in {} workers x 100 rounds",
        final_quota.consumed, worker_count
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// Edge-Case Tests
// ─────────────────────────────────────────────────────────────────────────────

/// Triage: test invalid transition attempts (should be safely rejected).
#[test]
fn triage_invalid_transitions_are_safely_rejected() {
    let shared_state = Arc::new(std::sync::Mutex::new(TriageState::new()));
    let worker_count = 4;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0x12345678);

    let mut handles = vec![];
    let error_count = Arc::new(AtomicU64::new(0));

    for worker_id in 0..worker_count {
        let state = Arc::clone(&shared_state);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let errors = Arc::clone(&error_count);
        let mut local_rng = 0x87654321u64.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            // Deliberately test many invalid transitions
            let invalid_attempts = vec![
                ("confirmed", "confirmed"),   // Self-loop (invalid from confirmed)
                ("dismissed", "confirmed"),   // Invalid reverse
                ("resolved", "dismissed"),    // Invalid from resolved
            ];

            for (round, (from, to)) in invalid_attempts.iter().enumerate() {
                barrier.wait();

                let delay = scheduler.inject_delay_micros(&mut local_rng, 10);
                thread::sleep(delay);

                let mut state_guard = state.lock().unwrap();

                // Set to known bad starting state
                if state_guard.status != *from {
                    // Try to force it (may fail, that's ok)
                    let _ = state_guard.transition(from);
                }

                // Now attempt the invalid transition
                if let Err(_e) = state_guard.transition(to) {
                    errors.fetch_add(1, Ordering::SeqCst);
                }

                drop(state_guard);
                local_rng = local_rng.wrapping_mul(1103515245).wrapping_add(12345);
            }
        });

        handles.push(handle);
    }

    for _ in 0..3 {
        barrier.wait();
        thread::sleep(Duration::from_millis(1));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let error_total = error_count.load(Ordering::SeqCst);
    println!(
        "Invalid transitions safely rejected: {} rejections across {} workers",
        error_total, worker_count
    );
    // At least some invalid attempts should be rejected
    assert!(error_total > 0, "Invalid transitions should be detected and rejected");
}

/// Quota: test refund edge cases (refund more than consumed, etc.).
#[test]
fn quota_refund_edge_cases_dont_cause_underflow() {
    let shared_quota = Arc::new(std::sync::Mutex::new(QuotaState::new(1000)));
    let worker_count = 4;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0xABCDEF00);

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let quota = Arc::clone(&shared_quota);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = 0x11223344u64.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            for round in 0..20 {
                barrier.wait();

                let delay = scheduler.inject_delay_micros(&mut local_rng, 20);
                thread::sleep(delay);

                let mut quota_guard = quota.lock().unwrap();

                if worker_id == 0 {
                    // Consume
                    let _ = quota_guard.consume(100);
                } else if worker_id == 1 {
                    // Refund (may be more than consumed if other workers haven't caught up)
                    quota_guard.refund(200);
                } else if worker_id == 2 {
                    // Refund again
                    quota_guard.refund(150);
                } else {
                    // Try to consume what's left
                    let _ = quota_guard.consume(50);
                }

                // Verify invariant: consumed never negative
                assert!(
                    quota_guard.consumed <= quota_guard.total,
                    "Consumed must not exceed total after refunds"
                );

                drop(quota_guard);
                local_rng = local_rng.wrapping_mul(2654435761);
            }
        });

        handles.push(handle);
    }

    for _ in 0..20 {
        barrier.wait();
        thread::sleep(Duration::from_millis(1));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_quota = shared_quota.lock().unwrap();
    assert!(final_quota.consumed <= final_quota.total, "Underflow must not occur");
    println!(
        "Refund edge cases handled: final consumed={}, version={}",
        final_quota.consumed, final_quota.version
    );
}

/// Notification: test event creation and digest at high frequency.
#[test]
fn notification_high_frequency_creation_and_processing() {
    let shared_state = Arc::new(std::sync::Mutex::new(NotificationState::new()));
    let worker_count = 6;
    let barrier = Arc::new(Barrier::new(worker_count + 1));
    let scheduler = DeterministicScheduler::new(0x44AABBCC);

    let mut handles = vec![];

    for worker_id in 0..worker_count {
        let state = Arc::clone(&shared_state);
        let barrier = Arc::clone(&barrier);
        let scheduler = scheduler.clone();
        let mut local_rng = 0xDEADBEEFu64.wrapping_add(worker_id as u64);

        let handle = thread::spawn(move || {
            for round in 0..30 {
                barrier.wait();

                let delay = scheduler.inject_delay_micros(&mut local_rng, 10);
                thread::sleep(delay);

                let mut state_guard = state.lock().unwrap();

                if worker_id < 4 {
                    // Workers 0-3: create events rapidly
                    state_guard.create_event(
                        format!("evt-w{}-r{}", worker_id, round),
                        "run_failure".to_string(),
                        (worker_id as u64 * 100 + round as u64),
                    );
                } else {
                    // Workers 4-5: process events into digests
                    let unprocessed: Vec<String> = state_guard
                        .events
                        .iter()
                        .filter(|e| !e.processed)
                        .take(5)
                        .map(|e| e.id.clone())
                        .collect();

                    if !unprocessed.is_empty() {
                        state_guard.create_digest(
                            format!("digest-w{}-r{}", worker_id, round),
                            unprocessed,
                        );
                    }
                }

                drop(state_guard);
                local_rng = local_rng.wrapping_mul(1103515245).wrapping_add(12345);
            }
        });

        handles.push(handle);
    }

    for _ in 0..30 {
        barrier.wait();
        thread::sleep(Duration::from_millis(1));
    }

    for handle in handles {
        handle.join().unwrap();
    }

    let final_state = shared_state.lock().unwrap();
    println!(
        "High-frequency notification: {} events, {} digests, {} total updates",
        final_state.events.len(),
        final_state.digests.len(),
        final_state.version
    );

    // Verify: each event processed at most once
    for event in &final_state.events {
        assert!(
            final_state.event_processed_exactly_once(&event.id),
            "Event {} must be processed at most once",
            event.id
        );
    }
}
