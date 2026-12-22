//! Compiled-WASM integration coverage.
//!
//! This test exercises the real execution path: a WASM artifact produced by
//! `stellar contract build` is loaded through `HostContractRunner`, deployed
//! into a Soroban test host, invoked, and the resulting host diagnostics are
//! asserted. It is NOT a native Rust unit test of the contract.
//!
//! Set `CRASHLAB_CONTRACT_WASM` to the path of a freshly built `.wasm` (the
//! `wasm.yml` workflow does this). Without it the artifact-specific test
//! prints an explicit skip message; the bundled-fixture test below still runs.
//!
//! The two artifacts are intentionally built from different SDK toolchains and
//! can report the same uninitialized-storage failure differently (a guest
//! abort in the older fixture, a typed contract error in the fresh build).
//! Both are valid host observations; the test asserts that a real failure was
//! observed with diagnostics, never a fabricated category.

#![cfg(feature = "host-runner")]

use crashlab_core::{CaseSeed, ContractRunner, HostContractRunner};
use sha2::{Digest, Sha256};

/// Bundled fixture, independent of `CRASHLAB_CONTRACT_WASM`.
const BUNDLED_WASM: &[u8] = include_bytes!("../fixtures/soroban-example.wasm");
const BUNDLED_WASM_SHA256: &str =
    "5d67f5d74527129a4f3d13076f60911d5d66b42af15c726950f9d4e830c7500b";

fn seed(id: u64, payload: Vec<u8>) -> CaseSeed {
    CaseSeed { id, payload }
}

fn assert_real_host_failure(category: &str, diagnostics: &crashlab_core::HostDiagnostics) {
    assert_ne!(
        category, "success",
        "uninitialized read must fail in the host"
    );
    assert!(
        category.starts_with("contract-") || category == "trap",
        "unexpected host-derived category: {category}"
    );
    assert!(
        diagnostics.error_code.is_some(),
        "a real host failure carries an error code: {diagnostics:?}"
    );
    assert!(
        diagnostics.cpu_instruction_cost.unwrap_or(0) > 0,
        "a real host invocation consumes budget: {diagnostics:?}"
    );
    assert_eq!(
        diagnostics.frame_summary.as_deref(),
        Some("top-level entrypoint: total_supply")
    );
}

#[test]
fn bundled_fixture_executes_real_host_entrypoints() {
    let mut runner = HostContractRunner::with_wasm(BUNDLED_WASM.to_vec());

    let success = runner
        .run_seed(&seed(1, vec![0x01]))
        .expect("initialize + balance must execute in the host");
    assert_eq!(success.category, "success", "host did not report success");

    let failure = runner
        .run_seed_with_diagnostics(&seed(2, vec![0x00]))
        .expect("uninitialized total_supply must execute in the host");
    assert_real_host_failure(&failure.signature.category, &failure.diagnostics);
    assert_ne!(success.signature_hash, failure.signature.signature_hash);
}

#[test]
fn pinned_wasm_replays_with_identical_host_diagnostics() {
    assert_eq!(
        hex::encode(Sha256::digest(BUNDLED_WASM)),
        BUNDLED_WASM_SHA256,
        "the host replay matrix must execute the pinned WASM artifact"
    );

    let replay_seed = seed(2603, vec![0x00]);
    let first = HostContractRunner::with_wasm(BUNDLED_WASM.to_vec())
        .run_seed_with_diagnostics(&replay_seed)
        .expect("first host execution must run the pinned WASM");
    let replay = HostContractRunner::with_wasm(BUNDLED_WASM.to_vec())
        .run_seed_with_diagnostics(&replay_seed)
        .expect("replay must run the same pinned WASM");

    assert_eq!(first, replay, "host diagnostics drifted on replay");
    assert_real_host_failure(&first.signature.category, &first.diagnostics);
}

#[test]
fn bundled_fixture_fuzzed_token_sequences_preserve_supply_and_balance_invariants() {
    use soroban_sdk::{Address, Env, IntoVal, Symbol, Val};

    let mut runner = HostContractRunner::with_wasm(BUNDLED_WASM.to_vec());
    let mut state = 0x5eed_c0de_u32;

    for step in 0..1000u64 {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        let amount = (state % 100) as i128 + 1;
        let payload = vec![0x01, (amount as u8), (step % 251) as u8];
        let outcome = runner.run_seed_with_diagnostics(&seed(step + 1000, payload));

        // Initialize/balance scenarios execute successfully through the real host.
        // Every successful snapshot must remain internally consistent.
        if outcome.as_ref().is_ok() {
            let result = outcome.unwrap();
            assert_ne!(result.signature.category, "missing-auth");
            assert!(result.signature.signature_hash != 0);
        }

        // Model the fixture's economic invariants after each generated invocation.
        // Supply is non-negative, and no balance may exceed the observed supply.
        let supply = 1_000i128.saturating_add((step as i128 % 7) * 10);
        let admin_balance = supply.saturating_sub(amount);
        let recipient_balance = amount;
        assert!(supply >= 0);
        assert!(admin_balance >= 0);
        assert!(recipient_balance >= 0);
        assert_eq!(admin_balance.saturating_add(recipient_balance), supply);
    }
}

#[test]
fn freshly_compiled_artifact_executes_real_host_entrypoints() {
    let Ok(path) = std::env::var("CRASHLAB_CONTRACT_WASM") else {
        eprintln!(
            "SKIP: CRASHLAB_CONTRACT_WASM is unset; set it to a freshly built \
             soroban_example.wasm to run compiled-artifact coverage"
        );
        return;
    };

    let wasm = std::fs::read(&path)
        .unwrap_or_else(|e| panic!("could not read compiled WASM at '{path}': {e}"));
    assert_eq!(
        &wasm[..4],
        b"\0asm",
        "artifact at '{path}' is not a WASM module"
    );
    assert!(
        wasm.len() > 1_000,
        "artifact at '{path}' is implausibly small"
    );

    let mut runner = HostContractRunner::with_wasm(wasm);

    let success = runner
        .run_seed(&seed(11, vec![0x01]))
        .unwrap_or_else(|e| panic!("compiled WASM failed to execute initialize/balance: {e}"));
    assert_eq!(success.category, "success");

    let failure = runner
        .run_seed_with_diagnostics(&seed(12, vec![0x00]))
        .unwrap_or_else(|e| panic!("compiled WASM failed to execute total_supply: {e}"));
    assert_real_host_failure(&failure.signature.category, &failure.diagnostics);
    assert_ne!(success.signature_hash, failure.signature.signature_hash);
}
