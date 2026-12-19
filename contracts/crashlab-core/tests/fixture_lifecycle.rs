//! Fixture lifecycle regression tests (#2636).
//!
//! The committed fixtures under `fixtures/` are the replay safety net. These
//! tests prove the lifecycle check over `fixtures/manifest.json` really guards
//! them: every committed fixture replays on the current engine, and deleting,
//! rotating, adding or letting a fixture drift is detected — both through the
//! library and through the real `crashlab fixture lifecycle` binary that CI runs.

use crashlab_core::{
    sha256_hex, verify_fixture_lifecycle, verify_manifest_file, FixtureIssue, FixtureManifest,
    ENGINE_VERSION,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

/// Copies the committed fixtures into a fresh temp dir the test may mutate.
fn sandbox(tag: &str) -> PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("crashlab-fixture-lifecycle-{tag}-{n}"));
    fs::create_dir_all(&dir).unwrap();
    for entry in fs::read_dir(fixtures_dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            fs::copy(&path, dir.join(path.file_name().unwrap())).unwrap();
        }
    }
    dir
}

fn load_manifest(dir: &Path) -> FixtureManifest {
    FixtureManifest::from_json(&fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap()
}

fn write_manifest(dir: &Path, manifest: &FixtureManifest) {
    fs::write(dir.join("manifest.json"), manifest.to_json().unwrap()).unwrap();
}

fn cli(manifest: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_crashlab"))
        .args(["fixture", "lifecycle", manifest.to_str().unwrap()])
        .output()
        .expect("run crashlab")
}

fn text(out: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

#[test]
fn every_committed_fixture_replays_on_the_current_engine() {
    let report = verify_manifest_file(&fixtures_dir().join("manifest.json"), None).unwrap();
    assert!(report.is_ok(), "{}", report.render());
    assert!(report.warnings().is_empty(), "{}", report.render());
    assert_eq!(report.checked, 4);
    assert_eq!(report.replayed, report.checked);
}

#[test]
fn committed_manifest_passes_through_the_cli() {
    let out = cli(&fixtures_dir().join("manifest.json"));
    assert!(out.status.success(), "{}", text(&out));
    assert!(text(&out).contains("4 checked, 4 replayed, 0 error(s)"));
}

#[test]
fn a_missing_fixture_fails_ci() {
    let dir = sandbox("missing");
    fs::remove_file(dir.join("empty_input_001.json")).unwrap();

    let report = verify_manifest_file(&dir.join("manifest.json"), None).unwrap();
    assert!(!report.is_ok());
    assert!(report.issues.contains(&FixtureIssue::MissingFile {
        id: "empty_input_001".into(),
        path: "empty_input_001.json".into(),
    }));

    let out = cli(&dir.join("manifest.json"));
    assert_eq!(out.status.code(), Some(1), "{}", text(&out));
    assert!(text(&out).contains("empty_input_001.json` is missing"));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_rotated_fixture_is_detected_by_checksum() {
    let dir = sandbox("rotated");
    // Same class, different bytes: only the checksum can notice this.
    fs::write(
        dir.join("empty_input_001.json"),
        "{\n  \"seed_id\": 8,\n  \"input_payload\": \"\",\n  \"mode\": \"invoker\",\n  \"failure_class\": \"empty-input\"\n}\n",
    )
    .unwrap();

    let report = verify_manifest_file(&dir.join("manifest.json"), None).unwrap();
    assert!(matches!(
        report.errors().as_slice(),
        [FixtureIssue::ChecksumMismatch { id, .. }] if id == "empty_input_001"
    ));
    assert_eq!(cli(&dir.join("manifest.json")).status.code(), Some(1));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_fixture_added_outside_the_manifest_is_reported() {
    let dir = sandbox("unlisted");
    fs::write(dir.join("sneaky_002.json"), "{}").unwrap();

    let report = verify_manifest_file(&dir.join("manifest.json"), None).unwrap();
    assert!(report.issues.contains(&FixtureIssue::UnlistedFile {
        path: "sneaky_002.json".into()
    }));
    assert!(!report.is_ok());
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn a_fixture_that_no_longer_replays_to_its_class_fails() {
    let dir = sandbox("class-drift");
    // Valid checksum, but the payload now classifies differently.
    let body = "{\n  \"seed_id\": 7,\n  \"input_payload\": \"e0ffaa\",\n  \"mode\": \"invoker\",\n  \"failure_class\": \"empty-input\"\n}\n";
    fs::write(dir.join("empty_input_001.json"), body).unwrap();
    let mut manifest = load_manifest(&dir);
    manifest
        .fixtures
        .get_mut("empty_input_001")
        .unwrap()
        .checksum = Some(sha256_hex(body.as_bytes()));
    write_manifest(&dir, &manifest);

    let report = verify_manifest_file(&dir.join("manifest.json"), None).unwrap();
    assert!(
        report.errors().iter().any(|i| matches!(
            i,
            FixtureIssue::ReplayFailed { id, expected, .. }
                if id == "empty_input_001" && expected == "empty-input"
        )),
        "{}",
        report.render()
    );
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn major_engine_version_drift_fails_but_minor_drift_is_only_reported() {
    let dir = sandbox("version-drift");
    let mut manifest = load_manifest(&dir);
    let (major, _, _) = crashlab_core::engine_version::parse_version(ENGINE_VERSION);

    manifest
        .fixtures
        .get_mut("empty_input_001")
        .unwrap()
        .properties
        .insert("engine_version".into(), format!("{}.0.0", major + 1));
    manifest
        .fixtures
        .get_mut("runtime_failure_001")
        .unwrap()
        .properties
        .insert("engine_version".into(), format!("{major}.99.0"));
    write_manifest(&dir, &manifest);

    let report = verify_manifest_file(&dir.join("manifest.json"), None).unwrap();
    let drift: Vec<_> = report
        .issues
        .iter()
        .filter(|i| matches!(i, FixtureIssue::EngineVersionDrift { .. }))
        .collect();
    assert_eq!(drift.len(), 2, "{}", report.render());
    assert_eq!(report.errors().len(), 1, "major drift is the only error");
    assert_eq!(
        report.warnings().len(),
        1,
        "minor drift is reported, not fatal"
    );

    let out = cli(&dir.join("manifest.json"));
    assert_eq!(out.status.code(), Some(1));
    assert!(text(&out).contains("drift"));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn minor_drift_alone_passes_with_a_warning() {
    let dir = sandbox("minor-drift");
    let mut manifest = load_manifest(&dir);
    let (major, _, _) = crashlab_core::engine_version::parse_version(ENGINE_VERSION);
    manifest
        .fixtures
        .get_mut("empty_input_001")
        .unwrap()
        .properties
        .insert("engine_version".into(), format!("{major}.99.0"));
    write_manifest(&dir, &manifest);

    let out = cli(&dir.join("manifest.json"));
    assert!(out.status.success(), "{}", text(&out));
    assert!(text(&out).contains("[warning]"), "{}", text(&out));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn an_unsupported_engine_schema_is_a_manifest_error() {
    let dir = sandbox("schema");
    let mut manifest = load_manifest(&dir);
    manifest.engine_schema_version = 9999;
    let report = verify_fixture_lifecycle(&manifest, &dir);
    assert!(report
        .errors()
        .iter()
        .any(|i| matches!(i, FixtureIssue::ManifestInvalid { .. })));
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn an_unreadable_manifest_exits_with_code_two() {
    let out = cli(Path::new("/definitely/not/a/manifest.json"));
    assert_eq!(out.status.code(), Some(2), "{}", text(&out));
}
