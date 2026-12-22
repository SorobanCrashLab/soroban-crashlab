//! CLI end-to-end workflow test (#2637).
//!
//! Individual commands are covered by `run_start_cli.rs` and friends; this test
//! runs the whole build → run → export → replay workflow, at shell level, via
//! `tests/e2e/cli_workflow.sh`. The script is the single source of truth, so
//! CI and a developer's terminal exercise exactly the same steps.
//!
//! Hermetic and deterministic: everything lives in a fresh temp state dir and
//! uses fixed seeds, the mock runner and committed data under `tests/e2e/data`.
//! Two negative controls prove the script really fails when the CLI misbehaves,
//! so a green run is meaningful.

#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

fn script() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/e2e/cli_workflow.sh")
}

fn unique_dir(tag: &str) -> PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("crashlab-cli-e2e-{tag}-{n}"));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn run_script(bin: &Path, work: &Path) -> Output {
    Command::new("sh")
        .arg(script())
        .env("CRASHLAB_BIN", bin)
        .env("E2E_DIR", work)
        .output()
        .expect("run cli_workflow.sh")
}

fn text(out: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

#[test]
fn full_build_run_export_replay_workflow_passes() {
    let work = unique_dir("full");
    let out = run_script(Path::new(env!("CARGO_BIN_EXE_crashlab")), &work);
    assert!(out.status.success(), "workflow failed:\n{}", text(&out));
    assert!(text(&out).contains("e2e OK"), "{}", text(&out));

    // Artifacts the workflow must leave behind.
    for artifact in [
        "state-a/runs/42/checkpoint.json",
        "state-b/runs/42/checkpoint.json",
        "archive-1.json",
        "imported.json",
        "shrunk.json",
        "repro.rs",
    ] {
        let path = work.join(artifact);
        assert!(
            fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false),
            "missing or empty artifact {}",
            path.display()
        );
    }
    let _ = fs::remove_dir_all(work);
}

#[test]
fn workflow_fails_when_the_binary_does_nothing() {
    let work = unique_dir("noop");
    let out = run_script(Path::new("/bin/true"), &work);
    assert!(!out.status.success(), "{}", text(&out));
    assert!(text(&out).contains("e2e FAIL"), "{}", text(&out));
    let _ = fs::remove_dir_all(work);
}

#[test]
fn workflow_fails_when_replay_accepts_a_tampered_bundle() {
    let work = unique_dir("lenient-replay");
    // Real binary for everything except `replay seed`, which always "matches".
    let shim = work.join("crashlab-shim");
    fs::write(
        &shim,
        format!(
            "#!/bin/sh\nif [ \"$1\" = replay ]; then echo 'replay matched: forced'; exit 0; fi\nexec \"{}\" \"$@\"\n",
            env!("CARGO_BIN_EXE_crashlab")
        ),
    )
    .unwrap();
    fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();

    let out = run_script(&shim, &work.join("state"));
    assert!(!out.status.success(), "{}", text(&out));
    assert!(
        text(&out).contains("tampered bundle replayed as a match"),
        "{}",
        text(&out)
    );
    let _ = fs::remove_dir_all(work);
}
