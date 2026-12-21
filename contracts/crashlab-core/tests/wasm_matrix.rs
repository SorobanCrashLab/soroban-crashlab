//! Compiled-WASM matrix integration tests (#2631).
//!
//! Exercises the real Soroban host execution path across multiple
//! SDK-compatible WASM artifacts, validates each module header and size,
//! verifies deterministic replay, and records SHA-256 hashes for every leg.
//!
//! Environment variables:
//! - `CRASHLAB_CONTRACT_WASM_MATRIX`: optional `;`- or newline-separated list
//!   of artifact entries formatted as `label@target=path`, `label=path`, or
//!   bare `path`.
//! - `CRASHLAB_CONTRACT_WASM`: optional single compiled artifact path (included
//!   as a leg when `CRASHLAB_CONTRACT_WASM_MATRIX` is unset).
//! - `CRASHLAB_WASM_MATRIX_REQUIRE_BUILT`: when set to `1` or `true`, fail if
//!   no freshly compiled artifact leg is present alongside the bundled fixture.
//! - `CRASHLAB_WASM_MATRIX_REPORT`: optional output file path for the JSON
//!   matrix report containing artifact sizes, SHA-256 hashes, and host outcomes.

#![cfg(feature = "host-runner")]

use crashlab_core::{CaseSeed, ContractRunner, HostContractRunner, HostDiagnostics};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// Committed baseline fixture built from an older SDK toolchain.
const BUNDLED_WASM: &[u8] = include_bytes!("../fixtures/soroban-example.wasm");
const BUNDLED_WASM_SHA256: &str =
    "5d67f5d74527129a4f3d13076f60911d5d66b42af15c726950f9d4e830c7500b";
const MIN_WASM_BYTES: usize = 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
struct MatrixArtifactSpec {
    label: String,
    target: String,
    path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct MatrixLegRecord {
    label: String,
    target: String,
    bytes: usize,
    sha256: String,
    success_category: String,
    success_signature_hash: u64,
    failure_category: String,
    failure_error_code: Option<u32>,
    failure_cpu_cost: Option<u64>,
    failure_frame_summary: Option<String>,
    replay_deterministic: bool,
}

fn seed(id: u64, payload: Vec<u8>) -> CaseSeed {
    CaseSeed { id, payload }
}

fn validate_wasm_bytes(label: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() <= MIN_WASM_BYTES {
        return Err(format!(
            "artifact '{label}' is implausibly small: {} bytes",
            bytes.len()
        ));
    }
    if &bytes[..4] != b"\0asm" {
        return Err(format!(
            "artifact '{label}' is missing the WASM magic header"
        ));
    }
    if &bytes[4..8] != b"\x01\0\0\0" {
        return Err(format!(
            "artifact '{label}' uses unsupported WASM version bytes {:?}",
            &bytes[4..8]
        ));
    }
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn parse_matrix_specs(raw: &str) -> Result<Vec<MatrixArtifactSpec>, String> {
    let mut specs = Vec::new();
    let mut seen_labels = BTreeSet::new();

    for entry in raw.split(|c| c == ';' || c == '\n') {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }

        let (label, target, path_str) = if let Some((left, right)) = trimmed.split_once('=') {
            let left = left.trim();
            let path_str = right.trim();
            if left.is_empty() || path_str.is_empty() {
                return Err(format!("malformed matrix entry '{trimmed}'"));
            }
            if let Some((lbl, tgt)) = left.split_once('@') {
                let lbl = lbl.trim();
                let tgt = tgt.trim();
                if lbl.is_empty() || tgt.is_empty() {
                    return Err(format!("malformed label@target in '{trimmed}'"));
                }
                (lbl.to_string(), tgt.to_string(), path_str)
            } else {
                (left.to_string(), "wasm32v1-none".to_string(), path_str)
            }
        } else {
            let path = Path::new(trimmed);
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| format!("could not derive label from '{trimmed}'"))?;
            (stem.to_string(), "wasm32v1-none".to_string(), trimmed)
        };

        if !seen_labels.insert(label.clone()) {
            return Err(format!("duplicate matrix leg label '{label}'"));
        }

        specs.push(MatrixArtifactSpec {
            label,
            target,
            path: PathBuf::from(path_str),
        });
    }

    Ok(specs)
}

fn discover_compiled_specs() -> Result<Vec<MatrixArtifactSpec>, String> {
    if let Ok(raw) = std::env::var("CRASHLAB_CONTRACT_WASM_MATRIX") {
        if !raw.trim().is_empty() {
            return parse_matrix_specs(&raw);
        }
    }

    let mut specs = Vec::new();
    let mut seen_paths = BTreeSet::new();

    if let Ok(path_str) = std::env::var("CRASHLAB_CONTRACT_WASM") {
        let trimmed = path_str.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            seen_paths.insert(canonical);
            specs.push(MatrixArtifactSpec {
                label: "env-compiled".to_string(),
                target: "wasm32v1-none".to_string(),
                path,
            });
        }
    }

    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let defaults = [
        (
            "release-default",
            manifest_dir.join("../target/wasm32v1-none/release/soroban_example.wasm"),
        ),
        (
            "debug-default",
            manifest_dir.join("../target/wasm32v1-none/debug/soroban_example.wasm"),
        ),
    ];

    for (label, path) in defaults {
        if !path.is_file() {
            continue;
        }
        let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if seen_paths.insert(canonical) {
            specs.push(MatrixArtifactSpec {
                label: label.to_string(),
                target: "wasm32v1-none".to_string(),
                path,
            });
        }
    }

    Ok(specs)
}

fn require_built_artifacts() -> bool {
    matches!(
        std::env::var("CRASHLAB_WASM_MATRIX_REQUIRE_BUILT")
            .ok()
            .as_deref(),
        Some("1" | "true" | "TRUE")
    )
}

fn assert_real_host_failure(label: &str, category: &str, diagnostics: &HostDiagnostics) {
    assert_ne!(
        category, "success",
        "leg '{label}': uninitialized read must fail in the host"
    );
    assert!(
        category.starts_with("contract-") || category == "trap",
        "leg '{label}': unexpected host-derived category '{category}'"
    );
    assert!(
        diagnostics.error_code.is_some(),
        "leg '{label}': real host failure must carry an error code: {diagnostics:?}"
    );
    assert!(
        diagnostics.cpu_instruction_cost.unwrap_or(0) > 0,
        "leg '{label}': real host invocation must consume CPU budget: {diagnostics:?}"
    );
    assert_eq!(
        diagnostics.frame_summary.as_deref(),
        Some("top-level entrypoint: total_supply"),
        "leg '{label}': unexpected frame summary"
    );
}

fn execute_matrix_leg(label: &str, target: &str, wasm: &[u8]) -> MatrixLegRecord {
    let sha256 = validate_wasm_bytes(label, wasm)
        .unwrap_or_else(|e| panic!("invalid WASM artifact for leg '{label}': {e}"));

    let mut runner = HostContractRunner::with_wasm(wasm.to_vec());
    let success = runner
        .run_seed(&seed(1, vec![0x01]))
        .unwrap_or_else(|e| panic!("leg '{label}': initialize + balance failed: {e}"));
    assert_eq!(
        success.category, "success",
        "leg '{label}': expected host success for initialize + balance"
    );

    let fail_seed = seed(2, vec![0x00]);
    let first = runner
        .run_seed_with_diagnostics(&fail_seed)
        .unwrap_or_else(|e| panic!("leg '{label}': uninitialized total_supply failed: {e}"));
    assert_real_host_failure(label, &first.signature.category, &first.diagnostics);
    assert_ne!(
        success.signature_hash, first.signature.signature_hash,
        "leg '{label}': success and failure signatures must differ"
    );

    let replay = HostContractRunner::with_wasm(wasm.to_vec())
        .run_seed_with_diagnostics(&fail_seed)
        .unwrap_or_else(|e| panic!("leg '{label}': replay execution failed: {e}"));
    assert_eq!(
        first, replay,
        "leg '{label}': host diagnostics drifted on replay"
    );

    MatrixLegRecord {
        label: label.to_string(),
        target: target.to_string(),
        bytes: wasm.len(),
        sha256,
        success_category: success.category,
        success_signature_hash: success.signature_hash,
        failure_category: first.signature.category,
        failure_error_code: first.diagnostics.error_code,
        failure_cpu_cost: first.diagnostics.cpu_instruction_cost,
        failure_frame_summary: first.diagnostics.frame_summary,
        replay_deterministic: first == replay,
    }
}

#[test]
fn matrix_spec_parser_accepts_label_target_and_bare_paths() {
    let specs =
        parse_matrix_specs("release@wasm32v1-none=/tmp/a.wasm;debug=/tmp/b.wasm\n/tmp/c.wasm")
            .expect("valid matrix specs must parse");

    assert_eq!(specs.len(), 3);
    assert_eq!(specs[0].label, "release");
    assert_eq!(specs[0].target, "wasm32v1-none");
    assert_eq!(specs[0].path, PathBuf::from("/tmp/a.wasm"));

    assert_eq!(specs[1].label, "debug");
    assert_eq!(specs[1].target, "wasm32v1-none");
    assert_eq!(specs[1].path, PathBuf::from("/tmp/b.wasm"));

    assert_eq!(specs[2].label, "c");
    assert_eq!(specs[2].target, "wasm32v1-none");
    assert_eq!(specs[2].path, PathBuf::from("/tmp/c.wasm"));
}

#[test]
fn matrix_spec_parser_rejects_duplicate_labels_and_empty_segments() {
    assert!(parse_matrix_specs("dup=/tmp/a.wasm;dup=/tmp/b.wasm").is_err());
    assert!(parse_matrix_specs("=/tmp/a.wasm").is_err());
    assert!(parse_matrix_specs("label=").is_err());
    assert!(parse_matrix_specs("@wasm32v1-none=/tmp/a.wasm").is_err());
    assert!(parse_matrix_specs("label@=/tmp/a.wasm").is_err());
}

#[test]
fn wasm_validator_checks_magic_version_size_and_records_sha256() {
    assert!(validate_wasm_bytes("tiny", b"\0asm\x01\0\0\0").is_err());

    let mut bad_magic = vec![0u8; MIN_WASM_BYTES + 16];
    bad_magic[..4].copy_from_slice(b"nope");
    assert!(validate_wasm_bytes("bad-magic", &bad_magic).is_err());

    let mut bad_version = vec![0u8; MIN_WASM_BYTES + 16];
    bad_version[..8].copy_from_slice(b"\0asm\x02\0\0\0");
    assert!(validate_wasm_bytes("bad-version", &bad_version).is_err());

    let hash = validate_wasm_bytes("bundled-fixture", BUNDLED_WASM)
        .expect("bundled fixture must validate");
    assert_eq!(hash.len(), 64);
    assert_eq!(hash, BUNDLED_WASM_SHA256);
}

#[test]
fn wasm_matrix_executes_every_artifact_and_records_hashes() {
    let mut records = Vec::new();
    let bundled = execute_matrix_leg("bundled-fixture", "bundled-sdk22-fixture", BUNDLED_WASM);
    assert_eq!(bundled.sha256, BUNDLED_WASM_SHA256);
    records.push(bundled);

    let compiled_specs =
        discover_compiled_specs().expect("failed to parse compiled WASM matrix specs");

    if compiled_specs.is_empty() {
        if require_built_artifacts() {
            panic!(
                "CRASHLAB_WASM_MATRIX_REQUIRE_BUILT is set, but no compiled WASM matrix \
                 legs were found"
            );
        }
        eprintln!(
            "SKIP: no freshly compiled WASM matrix legs found; set \
             CRASHLAB_CONTRACT_WASM_MATRIX or build soroban-example for wasm32v1-none"
        );
    }

    for spec in compiled_specs {
        let wasm = std::fs::read(&spec.path).unwrap_or_else(|e| {
            panic!(
                "could not read WASM artifact '{}' at '{}': {e}",
                spec.label,
                spec.path.display()
            )
        });
        records.push(execute_matrix_leg(&spec.label, &spec.target, &wasm));
    }

    let mut seen_labels = BTreeSet::new();
    for record in &records {
        assert!(
            seen_labels.insert(record.label.clone()),
            "duplicate leg label '{}'",
            record.label
        );
        assert_eq!(record.sha256.len(), 64);
        assert!(record.replay_deterministic);
        let line = serde_json::to_string(record).expect("serialize matrix leg record");
        println!("WASM_MATRIX_LEG {line}");
    }

    if let Ok(report_path) = std::env::var("CRASHLAB_WASM_MATRIX_REPORT") {
        let trimmed = report_path.trim();
        if !trimmed.is_empty() {
            let json =
                serde_json::to_string_pretty(&records).expect("serialize matrix report JSON");
            std::fs::write(trimmed, json).unwrap_or_else(|e| {
                panic!("failed to write WASM matrix report to '{trimmed}': {e}")
            });
        }
    }
}
