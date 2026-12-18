//! Cross-process determinism suite (issue #2628).
//!
//! Every other determinism check in this crate runs inside a single process,
//! where hasher seeds, allocator layout, thread scheduling, the working
//! directory and the ambient environment are all shared between the two runs
//! being compared. That hides a whole class of bugs: a campaign that iterates a
//! `HashMap`, reads `CRASHLAB_PRESET`, resolves a relative path or races two
//! workers can look deterministic in-process and still diverge between runs.
//!
//! This suite runs *equivalent campaigns in separate OS processes* and compares
//! their normalized reports byte-for-byte:
//!
//! * **Library campaign** — the test binary re-executes itself (see
//!   [`child_campaign_entrypoint`]) to run a havoc → classify → mock-run →
//!   bundle → replay campaign. The two children get a different working
//!   directory, timezone, locale, ambient `CRASHLAB_PRESET`, and a different
//!   worker-thread count, and each one gets fresh `RandomState` hasher keys.
//! * **CLI campaign** — the real `crashlab run start` binary is run twice
//!   against separate state directories and environments. Its stdout and its
//!   final checkpoint are normalized (wall-clock rates and the state-dir path
//!   are masked) and compared.
//!
//! Cross-platform: when `CRASHLAB_DETERMINISM_REPORT_DIR` is set, the
//! normalized reports are also written there. CI runs this suite on two
//! operating systems and diffs the reports between them
//! (`.github/workflows/cross-process-determinism.yml`), so platform drift fails
//! the build too.

use crashlab_core::{
    crash_signature_from_seed, derive_seed_state, replay_seed_bundle, save_case_bundle_json,
    to_bundle, CampaignPreset, CaseSeed, ContractRunner, HavocConfig, HavocMutator, MockRunner,
    Mutator, SeededPrng, ENGINE_VERSION,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

// ── Child-process protocol ──────────────────────────────────────────────────

/// Set to `child` to make [`child_campaign_entrypoint`] run a campaign.
const ROLE_ENV: &str = "CRASHLAB_DETERMINISM_ROLE";
/// Where the child writes its normalized JSON report.
const OUT_ENV: &str = "CRASHLAB_DETERMINISM_OUT";
/// Where the child writes its process id (kept out of the report on purpose).
const PID_ENV: &str = "CRASHLAB_DETERMINISM_PID_OUT";
/// Number of worker threads the child splits the campaign across.
const THREADS_ENV: &str = "CRASHLAB_DETERMINISM_THREADS";
/// Optional directory that receives normalized reports for cross-OS diffing.
const REPORT_DIR_ENV: &str = "CRASHLAB_DETERMINISM_REPORT_DIR";

/// The campaigns every process runs. Covers all presets so per-preset
/// `base_seed` and intensity both flow through the comparison.
const CAMPAIGNS: [(CampaignPreset, u64); 3] = [
    (CampaignPreset::Smoke, 96),
    (CampaignPreset::Nightly, 48),
    (CampaignPreset::Deep, 24),
];

/// Havoc rounds applied on top of each generated seed.
const HAVOC_ROUNDS: usize = 3;

// ── Normalized report model ─────────────────────────────────────────────────

/// One executed case. Every field is a pure function of the campaign inputs;
/// nothing process- or host-specific (paths, pids, timings) is allowed here.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct CaseRecord {
    round: usize,
    payload_hex: String,
    category: String,
    digest: u64,
    signature_hash: u64,
    mock_signature_hash: u64,
    bundle_sha256: String,
    replay_category: String,
    replay_signature_hash: u64,
    replay_matches: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct SeedRecord {
    seed_index: u64,
    cases: Vec<CaseRecord>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct CampaignSummary {
    preset: String,
    base_seed: u64,
    seeds: u64,
    cases: u64,
    unique_signatures: u64,
    replay_mismatches: u64,
    /// Sorted, so ordering never depends on hasher state.
    categories: BTreeMap<String, u64>,
    /// SHA-256 over the per-seed records in seed-index order.
    records_sha256: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct CampaignReport {
    summary: CampaignSummary,
    records: Vec<SeedRecord>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct DeterminismReport {
    schema: u32,
    engine_version: String,
    havoc_rounds: usize,
    campaigns: Vec<CampaignReport>,
}

// ── Campaign engine ─────────────────────────────────────────────────────────

/// Mirrors `crashlab run start`: payload length scales with preset intensity.
fn payload_len_for(intensity_bps: u32) -> usize {
    8 + (intensity_bps as usize / 1_000)
}

/// Mirrors `crashlab run start`'s seed schedule for a global seed index.
fn build_seed(base_seed: u64, seed_index: u64, payload_len: usize) -> CaseSeed {
    let mut prng = SeededPrng::new(base_seed ^ seed_index.wrapping_mul(0x9E37_79B9_7F4A_7C15));
    CaseSeed {
        id: seed_index,
        payload: prng.mutation_stream(payload_len),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn run_case(round: usize, case: &CaseSeed, runner: &mut MockRunner) -> CaseRecord {
    let signature = crash_signature_from_seed(case);
    let mock = runner
        .run_seed(case)
        .unwrap_or_else(|e| panic!("mock runner failed on seed {}: {e}", case.id));

    let bundle = to_bundle(case.clone());
    let bundle_bytes = save_case_bundle_json(&bundle).expect("serialize case bundle");
    let replay = replay_seed_bundle(&bundle);

    CaseRecord {
        round,
        payload_hex: hex::encode(&case.payload),
        category: signature.category,
        digest: signature.digest,
        signature_hash: signature.signature_hash,
        mock_signature_hash: mock.signature_hash,
        bundle_sha256: sha256_hex(&bundle_bytes),
        replay_category: replay.actual.category,
        replay_signature_hash: replay.actual.signature_hash,
        replay_matches: replay.matches,
    }
}

fn run_seed_index(preset: CampaignPreset, seed_index: u64) -> SeedRecord {
    let params = preset.parameters();
    let payload_len = payload_len_for(params.mutation_intensity_bps);
    let mutator = HavocMutator::new(HavocConfig::default());
    let mut runner = MockRunner::default();

    let mut current = build_seed(params.base_seed, seed_index, payload_len);
    let mut rng_state = derive_seed_state(&current);
    let mut cases = Vec::with_capacity(HAVOC_ROUNDS + 1);
    cases.push(run_case(0, &current, &mut runner));
    for round in 1..=HAVOC_ROUNDS {
        current = mutator.mutate(&current, &mut rng_state);
        cases.push(run_case(round, &current, &mut runner));
    }
    SeedRecord { seed_index, cases }
}

/// Runs one campaign, splitting seed indices round-robin across `threads`
/// workers. The merged result is sorted by seed index, so the worker count is
/// an execution detail that must never show up in the report.
fn run_campaign(preset: CampaignPreset, seeds: u64, threads: usize) -> CampaignReport {
    let threads = threads.max(1) as u64;
    let mut records: Vec<SeedRecord> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..threads)
            .map(|worker| {
                scope.spawn(move || {
                    (0..seeds)
                        .filter(|i| i % threads == worker)
                        .map(|i| run_seed_index(preset, i))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().expect("campaign worker panicked"))
            .collect()
    });
    records.sort_by_key(|r| r.seed_index);

    let mut categories = BTreeMap::new();
    // A HashSet is fine here: only its size is reported, never its order.
    let mut unique = HashSet::new();
    let mut cases = 0u64;
    let mut replay_mismatches = 0u64;
    for case in records.iter().flat_map(|r| r.cases.iter()) {
        cases += 1;
        *categories.entry(case.category.clone()).or_insert(0u64) += 1;
        unique.insert((case.category.clone(), case.signature_hash));
        if !case.replay_matches {
            replay_mismatches += 1;
        }
    }
    let records_json = serde_json::to_vec(&records).expect("serialize records");

    CampaignReport {
        summary: CampaignSummary {
            preset: preset.as_str().to_string(),
            base_seed: preset.parameters().base_seed,
            seeds,
            cases,
            unique_signatures: unique.len() as u64,
            replay_mismatches,
            categories,
            records_sha256: sha256_hex(&records_json),
        },
        records,
    }
}

fn run_all_campaigns(threads: usize) -> DeterminismReport {
    DeterminismReport {
        schema: 1,
        engine_version: ENGINE_VERSION.to_string(),
        havoc_rounds: HAVOC_ROUNDS,
        campaigns: CAMPAIGNS
            .iter()
            .map(|&(preset, seeds)| run_campaign(preset, seeds, threads))
            .collect(),
    }
}

fn render_report(report: &DeterminismReport) -> String {
    let mut s = serde_json::to_string_pretty(report).expect("serialize report");
    s.push('\n');
    s
}

// ── Process helpers ─────────────────────────────────────────────────────────

fn unique_tmp(tag: &str) -> PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time")
        .as_nanos();
    std::env::temp_dir().join(format!("crashlab-xproc-{tag}-{}-{n}", std::process::id()))
}

/// Environment perturbations for one child process.
struct ChildEnv<'a> {
    cwd: &'a Path,
    threads: usize,
    vars: &'a [(&'a str, &'a str)],
}

/// Re-executes this test binary so only [`child_campaign_entrypoint`] runs,
/// and returns `(report, child_pid)`.
fn spawn_child_campaign(dir: &Path, name: &str, env: &ChildEnv) -> (String, u32) {
    let out = dir.join(format!("{name}.json"));
    let pid_out = dir.join(format!("{name}.pid"));
    let exe = std::env::current_exe().expect("current test executable");

    let mut cmd = Command::new(exe);
    cmd.args([
        "child_campaign_entrypoint",
        "--exact",
        "--nocapture",
        "--test-threads=1",
    ])
    .current_dir(env.cwd)
    .env(ROLE_ENV, "child")
    .env(OUT_ENV, &out)
    .env(PID_ENV, &pid_out)
    .env(THREADS_ENV, env.threads.to_string())
    // Never let a parent's report dir or a stale role leak into the child.
    .env_remove(REPORT_DIR_ENV);
    for (k, v) in env.vars {
        cmd.env(k, v);
    }

    let output = cmd.output().expect("spawn child campaign process");
    assert!(
        output.status.success(),
        "child campaign {name} failed: {:?}\nstdout: {}\nstderr: {}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let report = fs::read_to_string(&out).unwrap_or_else(|e| {
        panic!(
            "child {name} wrote no report at {} ({e}); stdout: {}",
            out.display(),
            String::from_utf8_lossy(&output.stdout)
        )
    });
    let pid = fs::read_to_string(&pid_out)
        .expect("child pid file")
        .trim()
        .parse::<u32>()
        .expect("child pid");
    (report, pid)
}

/// Panics with the first differing line so a CI failure is actionable.
fn assert_reports_equal(what: &str, left_name: &str, left: &str, right_name: &str, right: &str) {
    if left == right {
        return;
    }
    let (line, l, r) = left
        .lines()
        .zip(right.lines())
        .enumerate()
        .find(|(_, (l, r))| l != r)
        .map(|(i, (l, r))| (i + 1, l.to_string(), r.to_string()))
        .unwrap_or_else(|| {
            let n = left.lines().count().min(right.lines().count());
            (
                n + 1,
                "<eof or trailing>".into(),
                "<eof or trailing>".into(),
            )
        });
    panic!(
        "{what}: normalized reports diverge between processes at line {line}\n  \
         {left_name}: {l}\n  {right_name}: {r}\n\
         (left {} lines, right {} lines)",
        left.lines().count(),
        right.lines().count()
    );
}

fn write_cross_platform_report(file: &str, contents: &str) {
    if let Ok(dir) = std::env::var(REPORT_DIR_ENV) {
        if dir.trim().is_empty() {
            return;
        }
        let dir = PathBuf::from(dir);
        fs::create_dir_all(&dir).expect("create report dir");
        fs::write(dir.join(file), contents).expect("write cross-platform report");
    }
}

// ── Child entrypoint ────────────────────────────────────────────────────────

/// Runs a campaign and writes its normalized report when spawned as a child.
///
/// Under a plain `cargo test` this is a no-op, so it never slows the suite or
/// duplicates work; [`spawn_child_campaign`] is the only caller that sets
/// [`ROLE_ENV`].
#[test]
fn child_campaign_entrypoint() {
    if std::env::var(ROLE_ENV).as_deref() != Ok("child") {
        return;
    }
    let out = std::env::var(OUT_ENV).expect("child requires output path");
    let pid_out = std::env::var(PID_ENV).expect("child requires pid path");
    let threads = std::env::var(THREADS_ENV)
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(1);

    let report = run_all_campaigns(threads);
    fs::write(&out, render_report(&report)).expect("write child report");
    fs::write(&pid_out, std::process::id().to_string()).expect("write child pid");
}

// ── Library campaign: separate processes ────────────────────────────────────

#[test]
fn library_campaign_reports_match_across_processes() {
    let base = unique_tmp("lib");
    let cwd_a = base.join("cwd-a");
    let cwd_b = base.join("nested").join("cwd-b");
    fs::create_dir_all(&cwd_a).unwrap();
    fs::create_dir_all(&cwd_b).unwrap();

    // Child A: single worker, UTC, C locale, ambient preset = smoke.
    let (report_a, pid_a) = spawn_child_campaign(
        &base,
        "child-a",
        &ChildEnv {
            cwd: &cwd_a,
            threads: 1,
            vars: &[
                ("TZ", "UTC"),
                ("LC_ALL", "C"),
                ("LANG", "C"),
                ("CRASHLAB_PRESET", "smoke"),
            ],
        },
    );
    // Child B: four racing workers, a non-UTC timezone, a different locale and
    // a conflicting ambient preset. None of this may reach the report.
    let (report_b, pid_b) = spawn_child_campaign(
        &base,
        "child-b",
        &ChildEnv {
            cwd: &cwd_b,
            threads: 4,
            vars: &[
                ("TZ", "Asia/Kolkata"),
                ("LC_ALL", "tr_TR.UTF-8"),
                ("LANG", "tr_TR.UTF-8"),
                ("CRASHLAB_PRESET", "deep"),
            ],
        },
    );

    // The comparison only means something if the campaigns really ran in
    // separate processes.
    let me = std::process::id();
    assert_ne!(pid_a, me, "child A ran in the parent process");
    assert_ne!(pid_b, me, "child B ran in the parent process");
    assert_ne!(pid_a, pid_b, "both children reported the same process");

    assert_reports_equal(
        "library campaign",
        "child-a",
        &report_a,
        "child-b",
        &report_b,
    );

    // The parent's own in-process run must agree with both children too.
    let in_process = render_report(&run_all_campaigns(2));
    assert_reports_equal(
        "library campaign",
        "child-a",
        &report_a,
        "in-process",
        &in_process,
    );

    // Guard against a vacuous pass: the report must carry real, varied work.
    let parsed: serde_json::Value = serde_json::from_str(&report_a).expect("parse report");
    let campaigns = parsed["campaigns"].as_array().expect("campaigns array");
    assert_eq!(campaigns.len(), CAMPAIGNS.len());
    for (c, &(preset, seeds)) in campaigns.iter().zip(CAMPAIGNS.iter()) {
        let s = &c["summary"];
        assert_eq!(s["preset"], preset.as_str());
        assert_eq!(s["seeds"], seeds);
        assert_eq!(s["cases"], seeds * (HAVOC_ROUNDS as u64 + 1));
        assert_eq!(
            s["replay_mismatches"],
            0,
            "{} campaign has bundles that do not replay to their own signature",
            preset.as_str()
        );
        assert!(
            s["unique_signatures"].as_u64().unwrap() > seeds / 2,
            "{} campaign produced suspiciously few unique signatures: {s}",
            preset.as_str()
        );
        assert!(
            s["categories"].as_object().unwrap().len() >= 2,
            "{} campaign exercised a single failure class: {s}",
            preset.as_str()
        );
    }
    // Different presets must produce different campaigns, otherwise the
    // equality above could be comparing constant output.
    let hashes: HashSet<&str> = campaigns
        .iter()
        .map(|c| c["summary"]["records_sha256"].as_str().unwrap())
        .collect();
    assert_eq!(
        hashes.len(),
        CAMPAIGNS.len(),
        "presets collapsed to one stream"
    );

    write_cross_platform_report("library-campaign.json", &report_a);
    let _ = fs::remove_dir_all(&base);
}

// ── CLI campaign: separate `crashlab run start` processes ───────────────────

const CLI_RUN_ID: &str = "2628";

fn crashlab_run_start(cwd: &Path, state_dir: &Path, vars: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_crashlab"));
    cmd.args([
        "run",
        "start",
        "--preset",
        "nightly",
        "--seeds",
        "120",
        "--budget",
        "120",
        "--run-id",
        CLI_RUN_ID,
        "--checkpoint-interval",
        "17",
        "--progress-interval",
        "25",
        "--output",
    ])
    .arg(state_dir)
    .current_dir(cwd)
    // Force the deterministic mock runner regardless of the caller's shell.
    .env_remove("CRASHLAB_RUNNER");
    for (k, v) in vars {
        cmd.env(k, v);
    }
    cmd.output().expect("run crashlab binary")
}

/// Wall-clock fields: their values legitimately differ between runs.
const VOLATILE_KEYS: [&str; 3] = ["seeds/sec", "elapsed", "cases_per_second"];

/// Masks wall-clock values and the per-run state directory, leaving every
/// count, signature tally and budget figure intact.
fn normalize_cli_stdout(stdout: &str, state_dir: &Path) -> String {
    let state = state_dir.display().to_string();
    let mut out = String::new();
    for line in stdout.lines() {
        let line = line.replace(&state, "<STATE_DIR>");
        let tokens: Vec<String> = line
            .split(' ')
            .map(|tok| match tok.split_once('=') {
                Some((k, _)) if VOLATILE_KEYS.contains(&k) => format!("{k}=<volatile>"),
                _ => tok.to_string(),
            })
            .collect();
        out.push_str(&tokens.join(" "));
        out.push('\n');
    }
    out
}

fn read_checkpoint(state_dir: &Path) -> String {
    let path = state_dir
        .join("runs")
        .join(CLI_RUN_ID)
        .join("checkpoint.json");
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

#[test]
fn normalizer_masks_only_volatile_fields() {
    let dir = Path::new("/tmp/state-x");
    let a = "progress: seeds/sec=10.5 cases=25 unique=24 elapsed=0.1s\nstate dir: /tmp/state-x";
    let b = "progress: seeds/sec=99.0 cases=25 unique=24 elapsed=7.2s\nstate dir: /tmp/state-x";
    assert_eq!(normalize_cli_stdout(a, dir), normalize_cli_stdout(b, dir));
    assert!(normalize_cli_stdout(a, dir).contains("state dir: <STATE_DIR>"));

    // A real behavioural difference must survive normalization.
    let c = "progress: seeds/sec=10.5 cases=25 unique=23 elapsed=0.1s\nstate dir: /tmp/state-x";
    assert_ne!(normalize_cli_stdout(a, dir), normalize_cli_stdout(c, dir));
}

#[test]
fn cli_campaign_reports_match_across_processes() {
    let base = unique_tmp("cli");
    let cwd_a = base.join("cwd-a");
    let cwd_b = base.join("cwd-b");
    let state_a = base.join("state-a");
    let state_b = base.join("deeper").join("state-b");
    fs::create_dir_all(&cwd_a).unwrap();
    fs::create_dir_all(&cwd_b).unwrap();

    let run_a = crashlab_run_start(&cwd_a, &state_a, &[("TZ", "UTC"), ("LC_ALL", "C")]);
    let run_b = crashlab_run_start(
        &cwd_b,
        &state_b,
        &[
            ("TZ", "America/Los_Angeles"),
            ("LC_ALL", "tr_TR.UTF-8"),
            // An explicit --preset must win over the ambient one.
            ("CRASHLAB_PRESET", "deep"),
        ],
    );
    for (name, out) in [("A", &run_a), ("B", &run_b)] {
        assert!(
            out.status.success(),
            "run {name} failed: {:?}\nstderr: {}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    let norm_a = normalize_cli_stdout(&String::from_utf8_lossy(&run_a.stdout), &state_a);
    let norm_b = normalize_cli_stdout(&String::from_utf8_lossy(&run_b.stdout), &state_b);
    assert_reports_equal("cli campaign stdout", "run-a", &norm_a, "run-b", &norm_b);

    // Non-vacuous: the report must describe a finished campaign with findings.
    assert!(norm_a.contains("preset=nightly"), "{norm_a}");
    assert!(norm_a.contains("seeds_processed=120"), "{norm_a}");
    assert!(norm_a.contains("health: cases=120"), "{norm_a}");
    assert!(norm_a.contains("unique_signatures="), "{norm_a}");
    assert!(!norm_a.contains("unique_signatures=0 "), "{norm_a}");

    // The persisted checkpoint is part of the campaign's observable output.
    let cp_a = read_checkpoint(&state_a);
    let cp_b = read_checkpoint(&state_b);
    assert_reports_equal("cli checkpoint", "run-a", &cp_a, "run-b", &cp_b);
    assert!(cp_a.contains("\"campaign_id\": \"nightly-w0\""), "{cp_a}");
    assert!(cp_a.contains("\"next_seed_index\": 120"), "{cp_a}");

    let mut report = norm_a.clone();
    report.push_str("--- checkpoint ---\n");
    report.push_str(&cp_a);
    write_cross_platform_report("cli-campaign.txt", &report);
    let _ = fs::remove_dir_all(&base);
}
