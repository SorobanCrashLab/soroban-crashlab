use crate::CaseBundle;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Normalized JSON scenario for cross-tool reuse.
///
/// Contains all information needed to reproduce a failing test case,
/// including the seed ID, input payload, execution mode, and expected failure class.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailureScenario {
    /// Unique identifier for the seed that produced this failure.
    pub seed_id: u64,

    /// Replay payload as a hex-encoded string for JSON compatibility.
    ///
    /// Exported bundles contain the already-mutated stored payload. Regression
    /// evaluation applies the canonical replay preparation, which is
    /// idempotent for an already-prepared payload.
    pub input_payload: String,

    /// Execution mode or context (e.g., "invoker", "contract", "none").
    pub mode: String,

    /// Expected failure classification (e.g., "runtime-failure", "empty-input").
    pub failure_class: String,
}

impl FailureScenario {
    /// Creates a new scenario from a bundle with the specified mode.
    ///
    /// # Arguments
    ///
    /// * `bundle` - The case bundle containing seed and signature information
    /// * `mode` - The execution mode or context string
    pub fn from_bundle(bundle: &CaseBundle, mode: impl Into<String>) -> Self {
        Self {
            seed_id: bundle.seed.id,
            input_payload: hex::encode(&bundle.seed.payload),
            mode: mode.into(),
            failure_class: bundle.signature.category.clone(),
        }
    }
}

/// Exports a failure scenario as a JSON string.
///
/// # Arguments
///
/// * `bundle` - The case bundle to export
/// * `mode` - The execution mode or context
///
/// # Returns
///
/// A JSON string representation of the failure scenario, or an error if serialization fails.
///
/// This exports the raw bundle payload. For public sharing, prefer
/// [`crate::export_sanitized_scenario_json`] so secret-like fragments are
/// scrubbed before the payload is hex-encoded into JSON.
///
/// # Example
///
/// ```rust
/// use crashlab_core::{to_bundle, CaseSeed};
/// use crashlab_core::scenario_export::export_scenario_json;
///
/// let bundle = to_bundle(CaseSeed { id: 42, payload: vec![1, 2, 3] });
/// let json = export_scenario_json(&bundle, "invoker").unwrap();
/// assert!(json.contains("\"seed_id\": 42"));
/// ```
pub fn export_scenario_json(
    bundle: &CaseBundle,
    mode: impl Into<String>,
) -> Result<String, serde_json::Error> {
    let scenario = FailureScenario::from_bundle(bundle, mode);
    serde_json::to_string_pretty(&scenario)
}

/// Exports a failing seed as a normalized JSON scenario for cross-tool reuse.
///
/// This is a focused variant of [`export_scenario_json`] that explicitly
/// documents the "failing seed" contract: the exported JSON always includes
/// the `seed_id`, hex-encoded `input_payload`, `mode`, and `failure_class`.
/// The output is stable and deterministic for the same input, making it
/// suitable for regression archives, replay harnesses, and external tools.
///
/// For sanitized public sharing (scrubbing secret-like fragments) use
/// [`crate::export_sanitized_scenario_json`] instead.
///
/// # Errors
///
/// Returns a [`serde_json::Error`] if JSON serialization fails (in practice
/// this does not happen for well-formed strings, but callers should handle it).
///
/// # Example
///
/// ```rust
/// use crashlab_core::{to_bundle, CaseSeed};
/// use crashlab_core::scenario_export::export_failing_seed_json;
///
/// let bundle = to_bundle(CaseSeed { id: 7, payload: vec![0x01, 0x02, 0x03] });
/// let json = export_failing_seed_json(&bundle, "invoker").unwrap();
///
/// // The output round-trips through serde_json.
/// let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
/// assert_eq!(parsed["seed_id"], 7);
/// assert_eq!(parsed["mode"], "invoker");
/// assert!(!parsed["input_payload"].as_str().unwrap().is_empty());
/// assert!(!parsed["failure_class"].as_str().unwrap().is_empty());
/// ```
pub fn export_failing_seed_json(
    bundle: &CaseBundle,
    mode: impl Into<String>,
) -> Result<String, serde_json::Error> {
    export_scenario_json(bundle, mode)
}

/// Exports an executed multi-step chain as a replayable scenario (#1858).
///
/// A multi-invocation seed has no single failing payload, so instead of
/// [`FailureScenario`] this emits a [`crate::SequenceScenario`]: one row per
/// step (hex payload, auth mode, expectation), the observed outcome per step,
/// and the aggregate verdict with the first-divergence step index.
///
/// Reload the chain with [`crate::import_sequence_json`] and re-run it through
/// [`crate::drive_sequence`] to replay the same call sequence.
///
/// # Example
///
/// ```rust
/// use crashlab_core::scenario_export::export_sequence_scenario_json;
/// use crashlab_core::sequence::{
///     SequenceSeed, SequenceStep, StepExpectation, StepOutcome,
/// };
/// use crashlab_core::{AuthMode, CaseSeed};
///
/// let seed = SequenceSeed::from_case_seed(&CaseSeed { id: 42, payload: vec![1, 2] });
/// let observed = vec![StepOutcome::Success];
/// let json = export_sequence_scenario_json(&seed, &observed).unwrap();
/// let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
/// assert_eq!(parsed["seed_id"], 42);
/// assert_eq!(parsed["verdict"], "matched");
/// let _ = SequenceStep::new(vec![], AuthMode::Enforce, StepExpectation::Any);
/// ```
pub fn export_sequence_scenario_json(
    seed: &crate::SequenceSeed,
    observed: &[crate::sequence::StepOutcome],
) -> Result<String, serde_json::Error> {
    crate::sequence::export_sequence_json(seed, observed)
}

/// Exports a collection of bundles as a deterministically ordered JSON suite.
///
/// Scenarios are sorted by `(seed_id, failure_class)` before serialization so
/// that consecutive exports of the same bundle set always produce byte-identical
/// output regardless of the order in which bundles were collected.
///
/// Reload and execute with [`crate::regression_suite::run_regression_suite_from_json`].
///
/// # Example
///
/// ```rust
/// use crashlab_core::{to_bundle, CaseSeed};
/// use crashlab_core::scenario_export::export_suite_json;
///
/// let b1 = to_bundle(CaseSeed { id: 2, payload: vec![0xA0] });
/// let b2 = to_bundle(CaseSeed { id: 1, payload: vec![1, 2, 3] });
/// let json_forward = export_suite_json(&[b1.clone(), b2.clone()], "invoker").unwrap();
/// let json_reverse = export_suite_json(&[b2, b1], "invoker").unwrap();
/// assert_eq!(json_forward, json_reverse);
/// ```
pub fn export_suite_json(
    bundles: &[CaseBundle],
    mode: impl Into<String> + Clone,
) -> Result<String, serde_json::Error> {
    let mut scenarios: Vec<FailureScenario> = bundles
        .iter()
        .map(|b| FailureScenario::from_bundle(b, mode.clone()))
        .collect();
    scenarios.sort_by(|a, b| {
        a.seed_id
            .cmp(&b.seed_id)
            .then_with(|| a.failure_class.cmp(&b.failure_class))
            .then_with(|| a.input_payload.cmp(&b.input_payload))
            .then_with(|| a.mode.cmp(&b.mode))
    });
    serde_json::to_string_pretty(&scenarios)
}

/// Exports a crash report in Markdown for issue attachments.
///
/// Includes signature context and a replay command section.
pub fn export_crash_report_markdown(
    bundle: &CaseBundle,
    mode: impl Into<String>,
    replay_command: impl Into<String>,
) -> String {
    let mode = mode.into();
    let replay_command = replay_command.into();
    let payload_hex = hex::encode(&bundle.seed.payload);

    format!(
        "# Crash Report\n\n## Signature Context\n- Category: `{}`\n- Digest: `{}`\n- Signature Hash: `{}`\n- Mode: `{}`\n\n## Seed\n- Seed ID: `{}`\n- Payload (hex): `{}`\n\n## Replay Command\n```bash\n{}\n```\n",
        bundle.signature.category,
        bundle.signature.digest,
        bundle.signature.signature_hash,
        mode,
        bundle.seed.id,
        payload_hex,
        replay_command
    )
}

fn is_valid_rust_ident(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first == '_' || first.is_ascii_alphabetic()) {
        return false;
    }
    chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

/// Builds a single `#[test] fn … { … }` regression block for `bundle`.
///
/// Shared with [`crate::regression_grouping::export_rust_regression_suite`] so suite export
/// stays byte-for-byte consistent with standalone fixture export.
pub(crate) fn format_rust_regression_test_fn(
    bundle: &CaseBundle,
    test_name: &str,
) -> Result<String, String> {
    if !is_valid_rust_ident(test_name) {
        return Err(
            "invalid test name: must be a non-empty Rust identifier (a-z, A-Z, 0-9, _)".into(),
        );
    }

    let payload_literal = if bundle.seed.payload.is_empty() {
        String::new()
    } else {
        bundle
            .seed
            .payload
            .iter()
            .map(|b| format!("0x{b:02x}"))
            .collect::<Vec<_>>()
            .join(", ")
    };

    Ok(format!(
        r#"#[test]
fn {test_name}() {{
    use crashlab_core::{{replay_seed_bundle, CaseBundle, CaseSeed, CrashSignature}};

    let bundle = CaseBundle {{
        seed: CaseSeed {{
            id: {seed_id},
            payload: vec![{payload_literal}],
        }},
        signature: CrashSignature {{
            category: {category:?}.to_string(),
            digest: {digest},
            signature_hash: {signature_hash},
        }},
        environment: None,
        failure_payload: vec![],
    }};

    let result = replay_seed_bundle(&bundle);
    assert_eq!(result.actual.category, {category:?});
    assert_eq!(result.actual.digest, {digest});
    assert_eq!(result.actual.signature_hash, {signature_hash});
    assert!(result.matches, "replay should match exported failing bundle signature");
}}
"#,
        test_name = test_name,
        seed_id = bundle.seed.id,
        payload_literal = payload_literal,
        category = bundle.signature.category,
        digest = bundle.signature.digest,
        signature_hash = bundle.signature.signature_hash
    ))
}

/// Exports a failing bundle as a Rust regression test fixture snippet.
///
/// The emitted snippet is deterministic and intended for inclusion in an
/// integration test harness that depends on `crashlab-core`.
pub fn export_rust_regression_fixture(
    bundle: &CaseBundle,
    test_name: &str,
) -> Result<String, String> {
    format_rust_regression_test_fn(bundle, test_name)
}

/// Derives a deterministic, valid Rust identifier for a test function from a bundle.
///
/// The name follows the pattern: `regression_seed_{id}_{hash_prefix}` where:
/// - `id` is the seed ID
/// - `hash_prefix` is the first 8 hex characters of the FNV-1a hash of the payload
///
/// This ensures:
/// - Determinism: same bundle always produces the same name
/// - Uniqueness: different bundles produce different names (with high probability)
/// - Validity: the result is always a valid Rust identifier
///
/// # Example
///
/// ```rust
/// use crashlab_core::{to_bundle, CaseSeed};
/// use crashlab_core::scenario_export::derive_test_name;
///
/// let bundle = to_bundle(CaseSeed { id: 42, payload: vec![1, 2, 3] });
/// let name = derive_test_name(&bundle);
/// assert!(name.starts_with("regression_seed_42_"));
/// assert_eq!(name.len(), "regression_seed_42_".len() + 8);
/// ```
pub fn derive_test_name(bundle: &CaseBundle) -> String {
    // Use FNV-1a hash (same as compute_signature_hash but only on payload)
    const FNV_OFFSET: u64 = 14695981039346656037;
    const FNV_PRIME: u64 = 1099511628211;

    let mut hash = FNV_OFFSET;
    for byte in &bundle.seed.payload {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(FNV_PRIME);
    }

    // Take first 8 hex characters for brevity
    let hash_prefix = format!("{:016x}", hash);
    let hash_short = &hash_prefix[..8];

    format!("regression_seed_{}_{}", bundle.seed.id, hash_short)
}

/// Writes a Rust regression test snippet to a file.
///
/// This function:
/// 1. Derives a deterministic test function name from the bundle
/// 2. Generates the Rust test snippet using `export_rust_regression_fixture`
/// 3. Writes the snippet to the specified output path
/// 4. Returns the path where the snippet was written
///
/// The output file will have a `.rs` extension. If the provided path does not
/// end with `.rs`, the extension will be appended.
///
/// # Arguments
///
/// * `bundle` - The failing case bundle to export
/// * `output_path` - The file path where the snippet should be written
///
/// # Returns
///
/// The canonical path where the snippet was written, or an error if:
/// - The test name derivation fails
/// - The snippet generation fails
/// - The file write fails
///
/// # Example
///
/// ```rust,no_run
/// use crashlab_core::{to_bundle, CaseSeed};
/// use crashlab_core::scenario_export::write_rust_regression_snippet;
/// use std::path::Path;
///
/// let bundle = to_bundle(CaseSeed { id: 42, payload: vec![1, 2, 3] });
/// let path = write_rust_regression_snippet(&bundle, Path::new("./failing_42.rs")).unwrap();
/// println!("Snippet written to: {}", path.display());
/// ```
pub fn write_rust_regression_snippet(
    bundle: &CaseBundle,
    output_path: &Path,
) -> Result<PathBuf, String> {
    // Derive deterministic test name
    let test_name = derive_test_name(bundle);

    // Generate the snippet
    let snippet = export_rust_regression_fixture(bundle, &test_name)?;

    // Ensure .rs extension
    let output_path = if output_path.extension().and_then(|s| s.to_str()) == Some("rs") {
        output_path.to_path_buf()
    } else {
        output_path.with_extension("rs")
    };

    // Write to file
    let mut file = fs::File::create(&output_path)
        .map_err(|e| format!("failed to create output file: {}", e))?;

    file.write_all(snippet.as_bytes())
        .map_err(|e| format!("failed to write snippet: {}", e))?;

    Ok(output_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{to_bundle, CaseSeed};

    /// Builds a bundle whose seed payload is genuinely empty, bypassing the
    /// deterministic mutation applied by [`to_bundle`].
    fn empty_input_bundle(id: u64) -> CaseBundle {
        let seed = CaseSeed {
            id,
            payload: vec![],
        };
        CaseBundle {
            seed: seed.clone(),
            signature: crate::classify(&seed),
            environment: None,
            failure_payload: Vec::new(),
            rpc_envelope: None,
            engine_version: crate::engine_version::ENGINE_VERSION.to_string(),
        }
    }

    #[test]
    fn scenario_contains_all_required_fields() {
        let bundle = to_bundle(CaseSeed {
            id: 123,
            payload: vec![0xAA, 0xBB, 0xCC],
        });

        let scenario = FailureScenario::from_bundle(&bundle, "invoker");

        assert_eq!(scenario.seed_id, 123);
        assert!(!scenario.input_payload.is_empty());
        assert_eq!(scenario.mode, "invoker");
        assert!(!scenario.failure_class.is_empty());
    }

    #[test]
    fn payload_is_hex_encoded() {
        let bundle = to_bundle(CaseSeed {
            id: 1,
            payload: vec![0x01, 0x02, 0x03],
        });

        let scenario = FailureScenario::from_bundle(&bundle, "contract");

        // After mutation, payload will be different, but should still be valid hex
        assert!(scenario
            .input_payload
            .chars()
            .all(|c| c.is_ascii_hexdigit()));
        assert_eq!(scenario.input_payload.len() % 2, 0); // Even length for hex
    }

    #[test]
    fn export_json_produces_valid_json() {
        let bundle = to_bundle(CaseSeed {
            id: 42,
            payload: vec![1, 2, 3, 4],
        });

        let json = export_scenario_json(&bundle, "none").unwrap();

        // Verify it's valid JSON by parsing it back
        let parsed: FailureScenario = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.seed_id, 42);
        assert_eq!(parsed.mode, "none");
    }

    #[test]
    fn json_contains_all_fields() {
        let bundle = to_bundle(CaseSeed {
            id: 999,
            payload: vec![0xFF],
        });

        let json = export_scenario_json(&bundle, "invoker").unwrap();

        assert!(json.contains("\"seed_id\""));
        assert!(json.contains("\"input_payload\""));
        assert!(json.contains("\"mode\""));
        assert!(json.contains("\"failure_class\""));
        assert!(json.contains("999"));
        assert!(json.contains("invoker"));
    }

    #[test]
    fn empty_payload_exports_successfully() {
        let bundle = empty_input_bundle(7);

        let scenario = FailureScenario::from_bundle(&bundle, "contract");

        assert_eq!(scenario.seed_id, 7);
        assert_eq!(scenario.input_payload, ""); // Empty hex string
        assert_eq!(scenario.failure_class, "empty-input");
    }

    #[test]
    fn different_modes_are_preserved() {
        let bundle = to_bundle(CaseSeed {
            id: 1,
            payload: vec![1],
        });

        let scenario_invoker = FailureScenario::from_bundle(&bundle, "invoker");
        let scenario_contract = FailureScenario::from_bundle(&bundle, "contract");
        let scenario_none = FailureScenario::from_bundle(&bundle, "none");

        assert_eq!(scenario_invoker.mode, "invoker");
        assert_eq!(scenario_contract.mode, "contract");
        assert_eq!(scenario_none.mode, "none");
    }

    #[test]
    fn suite_export_is_deterministic_regardless_of_input_order() {
        let b1 = to_bundle(CaseSeed {
            id: 2,
            payload: vec![0xA0],
        });
        let b2 = to_bundle(CaseSeed {
            id: 1,
            payload: vec![1, 2, 3],
        });

        let json_forward = export_suite_json(&[b1.clone(), b2.clone()], "invoker").unwrap();
        let json_reverse = export_suite_json(&[b2, b1], "invoker").unwrap();

        assert_eq!(
            json_forward, json_reverse,
            "suite export must be byte-identical regardless of bundle input order"
        );
    }

    #[test]
    fn suite_export_orders_by_seed_id_ascending() {
        let b1 = to_bundle(CaseSeed {
            id: 10,
            payload: vec![1],
        });
        let b2 = to_bundle(CaseSeed {
            id: 5,
            payload: vec![1],
        });
        let b3 = to_bundle(CaseSeed {
            id: 1,
            payload: vec![1],
        });

        let json = export_suite_json(&[b1, b2, b3], "none").unwrap();
        let parsed: Vec<FailureScenario> = serde_json::from_str(&json).unwrap();

        assert_eq!(parsed[0].seed_id, 1);
        assert_eq!(parsed[1].seed_id, 5);
        assert_eq!(parsed[2].seed_id, 10);
    }

    #[test]
    fn suite_export_empty_slice_produces_empty_array() {
        let json = export_suite_json(&[], "invoker").unwrap();
        let parsed: Vec<FailureScenario> = serde_json::from_str(&json).unwrap();
        assert!(parsed.is_empty());
    }

    #[test]
    fn failure_class_matches_bundle_signature() {
        let bundle = to_bundle(CaseSeed {
            id: 50,
            payload: vec![1; 100], // Oversized
        });

        let scenario = FailureScenario::from_bundle(&bundle, "invoker");

        assert_eq!(scenario.failure_class, bundle.signature.category);
    }

    #[test]
    fn rust_fixture_export_contains_regression_test_shape() {
        let bundle = to_bundle(CaseSeed {
            id: 42,
            payload: vec![0x0A, 0x0B, 0x0C],
        });

        let fixture = export_rust_regression_fixture(&bundle, "seed_42_runtime").unwrap();

        assert!(fixture.contains("fn seed_42_runtime()"));
        assert!(fixture.contains("CaseSeed"));
        assert!(fixture.contains("replay_seed_bundle"));
        assert!(fixture.contains("assert_eq!(result.actual.category"));
        // The category is now based on FailureClass, not "runtime-failure"
        assert!(
            fixture.contains("result.actual.category")
                || fixture.contains("result.expected.category")
        );
    }

    #[test]
    fn rust_fixture_export_rejects_invalid_test_name() {
        let bundle = to_bundle(CaseSeed {
            id: 8,
            payload: vec![1, 2, 3],
        });

        let err = export_rust_regression_fixture(&bundle, "seed 8 bad name").unwrap_err();
        assert!(err.contains("test name"));
    }

    #[test]
    fn markdown_export_contains_signature_context_and_replay_command() {
        let bundle = to_bundle(CaseSeed {
            id: 77,
            payload: vec![0xAA, 0xBB],
        });

        let md = export_crash_report_markdown(
            &bundle,
            "invoker",
            "cargo run --bin replay-single-seed ./bundle.json",
        );

        assert!(md.contains("Signature Context"));
        assert!(md.contains(&bundle.signature.category));
        assert!(md.contains(&bundle.signature.digest.to_string()));
        assert!(md.contains(&bundle.signature.signature_hash.to_string()));
        assert!(md.contains("cargo run --bin replay-single-seed"));
    }

    // ── export_failing_seed_json ───────────────────────────────────────────────

    #[test]
    fn export_failing_seed_json_produces_valid_json() {
        let bundle = to_bundle(CaseSeed {
            id: 42,
            payload: vec![0x10, 0x20, 0x30],
        });

        let json = export_failing_seed_json(&bundle, "invoker").unwrap();

        let parsed: FailureScenario = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.seed_id, 42);
        assert_eq!(parsed.mode, "invoker");
        assert!(!parsed.input_payload.is_empty());
        assert!(!parsed.failure_class.is_empty());
    }

    #[test]
    fn export_failing_seed_json_matches_export_scenario_json() {
        // The two functions must produce identical output for the same inputs
        // so consumers can rely on either API without divergence.
        let bundle = to_bundle(CaseSeed {
            id: 99,
            payload: vec![0xFF, 0x01],
        });

        let from_failing = export_failing_seed_json(&bundle, "contract").unwrap();
        let from_generic = export_scenario_json(&bundle, "contract").unwrap();

        assert_eq!(
            from_failing, from_generic,
            "export_failing_seed_json and export_scenario_json must produce identical output"
        );
    }

    #[test]
    fn export_failing_seed_json_contains_all_required_keys() {
        let bundle = to_bundle(CaseSeed {
            id: 5,
            payload: vec![0xAB],
        });

        let json = export_failing_seed_json(&bundle, "none").unwrap();

        assert!(json.contains("\"seed_id\""), "missing seed_id field");
        assert!(
            json.contains("\"input_payload\""),
            "missing input_payload field"
        );
        assert!(json.contains("\"mode\""), "missing mode field");
        assert!(
            json.contains("\"failure_class\""),
            "missing failure_class field"
        );
    }

    #[test]
    fn export_failing_seed_json_is_deterministic_for_same_seed() {
        let bundle = to_bundle(CaseSeed {
            id: 17,
            payload: vec![0x01, 0x02],
        });

        let json1 = export_failing_seed_json(&bundle, "invoker").unwrap();
        let json2 = export_failing_seed_json(&bundle, "invoker").unwrap();

        assert_eq!(
            json1, json2,
            "repeated exports of the same bundle must produce identical JSON"
        );
    }

    #[test]
    fn export_failing_seed_json_empty_payload_is_accepted() {
        let bundle = empty_input_bundle(0);

        let json = export_failing_seed_json(&bundle, "none").unwrap();

        let parsed: FailureScenario = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.seed_id, 0);
        assert_eq!(parsed.input_payload, "");
        assert_eq!(parsed.failure_class, "empty-input");
    }

    // ── derive_test_name ──────────────────────────────────────────────────────

    #[test]
    fn derive_test_name_is_deterministic() {
        let bundle = to_bundle(CaseSeed {
            id: 42,
            payload: vec![1, 2, 3],
        });

        let name1 = derive_test_name(&bundle);
        let name2 = derive_test_name(&bundle);

        assert_eq!(name1, name2);
    }

    #[test]
    fn derive_test_name_is_valid_rust_identifier() {
        let bundle = to_bundle(CaseSeed {
            id: 123,
            payload: vec![0xAA, 0xBB, 0xCC],
        });

        let name = derive_test_name(&bundle);

        // Must start with letter or underscore
        assert!(name.chars().next().unwrap().is_ascii_alphabetic() || name.starts_with('_'));
        // Must contain only alphanumeric and underscores
        assert!(name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
    }

    #[test]
    fn derive_test_name_includes_seed_id() {
        let bundle = to_bundle(CaseSeed {
            id: 999,
            payload: vec![1],
        });

        let name = derive_test_name(&bundle);

        assert!(name.contains("999"));
    }

    #[test]
    fn derive_test_name_differs_for_different_payloads() {
        let bundle1 = to_bundle(CaseSeed {
            id: 1,
            payload: vec![1, 2, 3],
        });
        let bundle2 = to_bundle(CaseSeed {
            id: 1,
            payload: vec![3, 2, 1],
        });

        let name1 = derive_test_name(&bundle1);
        let name2 = derive_test_name(&bundle2);

        assert_ne!(name1, name2);
    }

    #[test]
    fn derive_test_name_differs_for_different_seed_ids() {
        let bundle1 = to_bundle(CaseSeed {
            id: 1,
            payload: vec![1, 2, 3],
        });
        let bundle2 = to_bundle(CaseSeed {
            id: 2,
            payload: vec![1, 2, 3],
        });

        let name1 = derive_test_name(&bundle1);
        let name2 = derive_test_name(&bundle2);

        assert_ne!(name1, name2);
    }

    #[test]
    fn derive_test_name_handles_empty_payload() {
        let bundle = to_bundle(CaseSeed {
            id: 0,
            payload: vec![],
        });

        let name = derive_test_name(&bundle);

        assert!(name.starts_with("regression_seed_0_"));
        assert!(is_valid_rust_ident(&name));
    }

    #[test]
    fn derive_test_name_format() {
        let bundle = to_bundle(CaseSeed {
            id: 42,
            payload: vec![0x01, 0x02],
        });

        let name = derive_test_name(&bundle);

        // Should be: regression_seed_{id}_{8_hex_chars}
        assert!(name.starts_with("regression_seed_42_"));
        let parts: Vec<&str> = name.split('_').collect();
        assert_eq!(parts.len(), 4); // regression, seed, id, hash
        assert_eq!(parts[3].len(), 8); // hash prefix is 8 chars
        assert!(parts[3].chars().all(|c| c.is_ascii_hexdigit()));
    }

    // ── write_rust_regression_snippet ────────────────────────────────────────

    #[test]
    fn write_snippet_creates_file_with_valid_rust_code() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let bundle = to_bundle(CaseSeed {
            id: 77,
            payload: vec![0x10, 0x20, 0x30],
        });

        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp_path = std::env::temp_dir().join(format!("test_snippet_{}.rs", n));

        let written_path = write_rust_regression_snippet(&bundle, &tmp_path).unwrap();

        assert!(written_path.exists());
        assert_eq!(written_path.extension().unwrap(), "rs");

        let content = fs::read_to_string(&written_path).unwrap();
        assert!(content.contains("#[test]"));
        assert!(content.contains("fn regression_seed_77_"));
        assert!(content.contains("CaseBundle"));
        assert!(content.contains("replay_seed_bundle"));

        let _ = fs::remove_file(&written_path);
    }

    #[test]
    fn write_snippet_adds_rs_extension_if_missing() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let bundle = to_bundle(CaseSeed {
            id: 88,
            payload: vec![0xAA],
        });

        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp_path = std::env::temp_dir().join(format!("test_snippet_{}", n));

        let written_path = write_rust_regression_snippet(&bundle, &tmp_path).unwrap();

        assert_eq!(written_path.extension().unwrap(), "rs");

        let _ = fs::remove_file(&written_path);
    }

    #[test]
    fn write_snippet_preserves_rs_extension() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let bundle = to_bundle(CaseSeed {
            id: 99,
            payload: vec![0xFF],
        });

        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp_path = std::env::temp_dir().join(format!("test_snippet_{}.rs", n));

        let written_path = write_rust_regression_snippet(&bundle, &tmp_path).unwrap();

        assert_eq!(written_path.extension().unwrap(), "rs");
        // Should not have double extension
        assert!(!written_path.to_string_lossy().ends_with(".rs.rs"));

        let _ = fs::remove_file(&written_path);
    }

    #[test]
    fn write_snippet_output_is_deterministic() {
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let bundle = to_bundle(CaseSeed {
            id: 111,
            payload: vec![0x11, 0x22],
        });

        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp_path1 = std::env::temp_dir().join(format!("test_snippet_{}a.rs", n));
        let tmp_path2 = std::env::temp_dir().join(format!("test_snippet_{}b.rs", n));

        let written_path1 = write_rust_regression_snippet(&bundle, &tmp_path1).unwrap();
        let written_path2 = write_rust_regression_snippet(&bundle, &tmp_path2).unwrap();

        let content1 = fs::read_to_string(&written_path1).unwrap();
        let content2 = fs::read_to_string(&written_path2).unwrap();

        assert_eq!(content1, content2);

        let _ = fs::remove_file(&written_path1);
        let _ = fs::remove_file(&written_path2);
    }

    // ── sequence export (#1858) ───────────────────────────────────────────────

    #[test]
    fn sequence_scenario_export_round_trips_through_import() {
        use crate::sequence::{import_sequence_json, SequenceSeed, StepExpectation, StepOutcome};

        let seed = SequenceSeed::new(
            42,
            vec![
                crate::sequence::SequenceStep::new(
                    vec![0x0A],
                    crate::AuthMode::Enforce,
                    StepExpectation::Success,
                ),
                crate::sequence::SequenceStep::new(
                    vec![0x0B],
                    crate::AuthMode::Enforce,
                    StepExpectation::Success,
                ),
            ],
        );
        let observed = vec![
            StepOutcome::Success,
            StepOutcome::Failure {
                class: "auth".to_string(),
            },
        ];

        let json = export_sequence_scenario_json(&seed, &observed).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["seed_id"], 42);
        assert_eq!(parsed["verdict"], "diverged@1");
        assert_eq!(parsed["divergence_step"], 1);
        assert_eq!(parsed["steps"].as_array().unwrap().len(), 2);

        let replayed = import_sequence_json(json.as_bytes()).unwrap();
        assert_eq!(replayed, seed, "export/import preserves the chain");
    }
}
