//! Fixture lifecycle verification (#2636).
//!
//! Committed fixtures can be deleted, rotated or silently drift from the
//! engine that replays them. This module checks every fixture a manifest lists
//! against the files on disk and the current engine, and reports **all**
//! problems at once so one CI run shows the full picture:
//!
//! | Issue | Meaning | Fails CI |
//! |---|---|---|
//! | [`FixtureIssue::MissingFile`] | manifest lists a fixture whose file is gone | yes |
//! | [`FixtureIssue::UnlistedFile`] | a fixture file exists that the manifest does not list | yes |
//! | [`FixtureIssue::ChecksumMismatch`] | file bytes differ from the recorded checksum (rotated/edited) | yes |
//! | [`FixtureIssue::ReplayFailed`] | the fixture no longer replays to its recorded failure class | yes |
//! | [`FixtureIssue::Unreadable`] | the file cannot be parsed as its declared `fixture_type` | yes |
//! | [`FixtureIssue::ManifestInvalid`] | manifest schema/engine-schema unsupported or malformed | yes |
//! | [`FixtureIssue::EngineVersionDrift`] (major) | recorded engine is a different major version | yes |
//! | [`FixtureIssue::EngineVersionDrift`] (minor/patch) | recorded engine is older/newer within the replay window | warning |
//!
//! # Manifest conventions
//!
//! Each [`FixtureMetadata`](crate::FixtureMetadata) entry may carry:
//!
//! * `properties["path"]` — file name relative to the fixtures directory
//!   (default: `<id>.json`);
//! * `properties["engine_version"]` — engine version the fixture was captured
//!   with (default: not checked);
//! * `checksum` — lowercase SHA-256 of the file bytes (required for the
//!   rotation check; a missing checksum is itself reported as a warning).
//!
//! Supported `fixture_type`s: `seed` (one [`FailureScenario`](crate::scenario_export::FailureScenario)),
//! `corpus` (a regression-suite JSON array) and `bundle` (a persisted case bundle).

use crate::engine_version::{drift_class, EngineDrift, ENGINE_VERSION};
use crate::fixture_compat::check_manifest_engine_schema;
use crate::fixture_manifest::{FixtureManifest, FixtureMetadata};
use crate::provenance::sha256_hex;
use crate::regression_suite::run_regression_suite;
use crate::scenario_export::FailureScenario;
use crate::{load_case_bundle_json, replay_seed_bundle};
use std::collections::BTreeSet;
use std::fmt;
use std::path::{Path, PathBuf};

/// File name of the committed manifest inside the fixtures directory.
pub const FIXTURE_MANIFEST_FILE: &str = "manifest.json";

/// One problem found by [`verify_fixture_lifecycle`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FixtureIssue {
    /// Manifest entry whose file does not exist.
    MissingFile { id: String, path: String },
    /// Fixture file on disk that no manifest entry points at.
    UnlistedFile { path: String },
    /// File bytes no longer match the checksum recorded in the manifest.
    ChecksumMismatch {
        id: String,
        path: String,
        expected: String,
        actual: String,
    },
    /// The fixture replays, but not to its recorded failure class.
    ReplayFailed {
        id: String,
        expected: String,
        actual: String,
    },
    /// The file exists but cannot be read or parsed as its `fixture_type`.
    Unreadable {
        id: String,
        path: String,
        reason: String,
    },
    /// The manifest itself is unsupported or malformed.
    ManifestInvalid { reason: String },
    /// Recorded engine version differs from the current engine.
    EngineVersionDrift {
        id: String,
        recorded: String,
        current: String,
        drift: EngineDrift,
    },
    /// Entry has no checksum, so rotation cannot be detected (warning).
    MissingChecksum { id: String },
}

impl FixtureIssue {
    /// `true` when this issue must fail CI; `false` for warnings that are only reported.
    pub fn is_error(&self) -> bool {
        match self {
            FixtureIssue::EngineVersionDrift { drift, .. } => matches!(drift, EngineDrift::Major),
            FixtureIssue::MissingChecksum { .. } => false,
            _ => true,
        }
    }
}

impl fmt::Display for FixtureIssue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FixtureIssue::MissingFile { id, path } => write!(
                f,
                "fixture `{id}`: file `{path}` is missing; restore it or remove the manifest entry"
            ),
            FixtureIssue::UnlistedFile { path } => write!(
                f,
                "fixture file `{path}` is not listed in the manifest; add an entry or delete the file"
            ),
            FixtureIssue::ChecksumMismatch {
                id,
                path,
                expected,
                actual,
            } => write!(
                f,
                "fixture `{id}`: `{path}` changed (sha256 {actual}, manifest has {expected}); \
                 if the change is intended, update the manifest checksum in the same commit"
            ),
            FixtureIssue::ReplayFailed {
                id,
                expected,
                actual,
            } => write!(
                f,
                "fixture `{id}`: expected failure class `{expected}` but the current engine replays `{actual}`"
            ),
            FixtureIssue::Unreadable { id, path, reason } => {
                write!(f, "fixture `{id}`: cannot load `{path}`: {reason}")
            }
            FixtureIssue::ManifestInvalid { reason } => write!(f, "manifest invalid: {reason}"),
            FixtureIssue::EngineVersionDrift {
                id,
                recorded,
                current,
                drift,
            } => write!(
                f,
                "fixture `{id}`: captured with engine {recorded}, current engine is {current} ({drift:?} drift)"
            ),
            FixtureIssue::MissingChecksum { id } => write!(
                f,
                "fixture `{id}`: no checksum recorded, rotation cannot be detected"
            ),
        }
    }
}

/// Outcome of a lifecycle pass.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LifecycleReport {
    /// Manifest entries examined.
    pub checked: usize,
    /// Entries that were replayed successfully on the current engine.
    pub replayed: usize,
    /// Everything found, in a stable order (errors and warnings).
    pub issues: Vec<FixtureIssue>,
}

impl LifecycleReport {
    /// Issues that fail CI.
    pub fn errors(&self) -> Vec<&FixtureIssue> {
        self.issues.iter().filter(|i| i.is_error()).collect()
    }

    /// Warnings that are only reported.
    pub fn warnings(&self) -> Vec<&FixtureIssue> {
        self.issues.iter().filter(|i| !i.is_error()).collect()
    }

    /// `true` when nothing fails CI.
    pub fn is_ok(&self) -> bool {
        self.errors().is_empty()
    }

    /// Multi-line human report.
    pub fn render(&self) -> String {
        let mut out = format!(
            "fixture lifecycle: {} checked, {} replayed, {} error(s), {} warning(s)\n",
            self.checked,
            self.replayed,
            self.errors().len(),
            self.warnings().len()
        );
        for issue in &self.issues {
            let tag = if issue.is_error() { "error" } else { "warning" };
            out.push_str(&format!("  [{tag}] {issue}\n"));
        }
        out
    }
}

fn entry_path(meta: &FixtureMetadata) -> String {
    meta.properties
        .get("path")
        .cloned()
        .unwrap_or_else(|| format!("{}.json", meta.id))
}

/// Replays one parsed fixture; returns `Err((expected, actual))` on a class mismatch.
fn replay_fixture(meta: &FixtureMetadata, bytes: &[u8]) -> Result<bool, FixtureIssue> {
    let unreadable = |reason: String| FixtureIssue::Unreadable {
        id: meta.id.clone(),
        path: entry_path(meta),
        reason,
    };
    match meta.fixture_type.as_str() {
        "seed" => {
            let scenario: FailureScenario =
                serde_json::from_slice(bytes).map_err(|e| unreadable(e.to_string()))?;
            replay_scenarios(meta, std::slice::from_ref(&scenario))
        }
        "corpus" => {
            let scenarios: Vec<FailureScenario> =
                serde_json::from_slice(bytes).map_err(|e| unreadable(e.to_string()))?;
            replay_scenarios(meta, &scenarios)
        }
        "bundle" => {
            let bundle = load_case_bundle_json(bytes).map_err(|e| unreadable(e.to_string()))?;
            let result = replay_seed_bundle(&bundle);
            if result.matches {
                Ok(true)
            } else {
                Err(FixtureIssue::ReplayFailed {
                    id: meta.id.clone(),
                    expected: result.expected.category,
                    actual: result.actual.category,
                })
            }
        }
        other => Err(unreadable(format!("unsupported fixture_type `{other}`"))),
    }
}

fn replay_scenarios(
    meta: &FixtureMetadata,
    scenarios: &[FailureScenario],
) -> Result<bool, FixtureIssue> {
    let summary = run_regression_suite(scenarios);
    match summary.cases.iter().find(|c| !c.passed) {
        None => Ok(true),
        Some(case) => Err(match &case.error {
            Some(reason) => FixtureIssue::Unreadable {
                id: meta.id.clone(),
                path: entry_path(meta),
                reason: reason.clone(),
            },
            None => FixtureIssue::ReplayFailed {
                id: meta.id.clone(),
                expected: case.expected_failure_class.clone(),
                actual: case
                    .actual_failure_class
                    .clone()
                    .unwrap_or_else(|| "none".to_string()),
            },
        }),
    }
}

/// Verifies every fixture listed in `manifest` against `dir` and the current engine.
///
/// Never short-circuits: all issues are collected so one CI run reports the
/// complete state of the fixture set.
pub fn verify_fixture_lifecycle(manifest: &FixtureManifest, dir: &Path) -> LifecycleReport {
    let mut report = LifecycleReport::default();

    if let Err(e) = manifest.validate() {
        report.issues.push(FixtureIssue::ManifestInvalid {
            reason: e.to_string(),
        });
    }
    for w in check_manifest_engine_schema(manifest).warnings {
        report
            .issues
            .push(FixtureIssue::ManifestInvalid { reason: w.message });
    }

    let mut ids: Vec<&String> = manifest.fixtures.keys().collect();
    ids.sort();
    let mut listed_paths: BTreeSet<String> = BTreeSet::new();

    for id in ids {
        let meta = &manifest.fixtures[id];
        report.checked += 1;
        let rel = entry_path(meta);
        listed_paths.insert(rel.clone());
        let path: PathBuf = dir.join(&rel);

        if let Some(recorded) = meta.properties.get("engine_version") {
            let drift = drift_class(recorded, ENGINE_VERSION);
            if drift != EngineDrift::None {
                report.issues.push(FixtureIssue::EngineVersionDrift {
                    id: meta.id.clone(),
                    recorded: recorded.clone(),
                    current: ENGINE_VERSION.to_string(),
                    drift,
                });
            }
        }

        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                report.issues.push(FixtureIssue::MissingFile {
                    id: meta.id.clone(),
                    path: rel,
                });
                continue;
            }
            Err(e) => {
                report.issues.push(FixtureIssue::Unreadable {
                    id: meta.id.clone(),
                    path: rel,
                    reason: e.to_string(),
                });
                continue;
            }
        };

        match &meta.checksum {
            Some(expected) => {
                let actual = sha256_hex(&bytes);
                if &actual != expected {
                    report.issues.push(FixtureIssue::ChecksumMismatch {
                        id: meta.id.clone(),
                        path: rel.clone(),
                        expected: expected.clone(),
                        actual,
                    });
                }
            }
            None => report.issues.push(FixtureIssue::MissingChecksum {
                id: meta.id.clone(),
            }),
        }

        match replay_fixture(meta, &bytes) {
            Ok(_) => report.replayed += 1,
            Err(issue) => report.issues.push(issue),
        }
    }

    // Files that exist but are not listed: a fixture added or rotated outside the manifest.
    if let Ok(entries) = std::fs::read_dir(dir) {
        let mut on_disk: Vec<String> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_file())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.ends_with(".json") && n != FIXTURE_MANIFEST_FILE)
            .collect();
        on_disk.sort();
        for name in on_disk {
            if !listed_paths.contains(&name) {
                report
                    .issues
                    .push(FixtureIssue::UnlistedFile { path: name });
            }
        }
    }

    report
}

/// Loads `manifest_path` and verifies the fixtures next to it (or in `dir_override`).
pub fn verify_manifest_file(
    manifest_path: &Path,
    dir_override: Option<&Path>,
) -> Result<LifecycleReport, String> {
    let text = std::fs::read_to_string(manifest_path)
        .map_err(|e| format!("cannot read {}: {e}", manifest_path.display()))?;
    let manifest = FixtureManifest::from_json(&text)
        .map_err(|e| format!("cannot parse {}: {e}", manifest_path.display()))?;
    let dir = dir_override
        .map(Path::to_path_buf)
        .or_else(|| manifest_path.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    Ok(verify_fixture_lifecycle(&manifest, &dir))
}
