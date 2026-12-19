#!/bin/sh
# Shell-level end-to-end workflow for the `crashlab` CLI (#2637).
#
#   build  -> the binary exists and answers
#   run    -> `run start` writes a checkpoint; two runs with the same seed agree
#   export -> `corpus export` / `corpus import` round-trip to the same archive id
#   replay -> `replay seed` matches, survives `shrink`, and a tampered bundle fails
#
# Everything happens inside one temporary state directory with fixed seeds, so
# the script is hermetic and deterministic. Usage:
#
#   CRASHLAB_BIN=/path/to/crashlab sh tests/e2e/cli_workflow.sh   # use a built binary
#   sh tests/e2e/cli_workflow.sh                                  # builds it first
#
# Exit 0 = whole workflow passed; any other exit prints `e2e FAIL: <reason>`.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
DATA="$HERE/data"
CONTRACTS=$(cd "$HERE/../../.." && pwd)

# The mock runner and a clean state root are part of the contract of this test.
unset CRASHLAB_RUNNER CRASHLAB_STATE_DIR CRASHLAB_PRESET RUST_LOG 2>/dev/null || true

fail() {
  echo "e2e FAIL: $*" >&2
  exit 1
}
step() { echo "== $*"; }

# ── build ──────────────────────────────────────────────────────────────────
step "build"
if [ -z "${CRASHLAB_BIN:-}" ]; then
  (cd "$CONTRACTS" && cargo build -q -p crashlab-core --bin crashlab) || fail "cargo build failed"
  CRASHLAB_BIN="$CONTRACTS/target/debug/crashlab"
fi
[ -x "$CRASHLAB_BIN" ] || fail "binary not found or not executable: $CRASHLAB_BIN"
bin() { "$CRASHLAB_BIN" "$@"; }

if [ -n "${E2E_DIR:-}" ]; then
  WORK="$E2E_DIR"
  mkdir -p "$WORK"
else
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/crashlab-e2e.XXXXXX")
  trap 'rm -rf "$WORK"' EXIT
fi

# Strip the only wall-clock-dependent fields and the state path from run output.
normalize() {
  sed -E \
    -e 's/(elapsed|cases_per_second|seeds\/sec)=[0-9.]+s?/\1=T/g' \
    -e "s#$1#<STATE>#g"
}

# ── run ────────────────────────────────────────────────────────────────────
step "run (two independent state dirs, same seeds)"
for side in a b; do
  state="$WORK/state-$side"
  bin run start --preset smoke --seeds 16 --budget 16 --run-id 42 \
    --checkpoint-interval 4 --progress-interval 8 --output "$state" \
    >"$WORK/run-$side.out" 2>"$WORK/run-$side.err" || fail "run start ($side) exited non-zero: $(cat "$WORK/run-$side.err")"
  grep -q "run 42 completed: seeds_processed=16" "$WORK/run-$side.out" \
    || fail "run ($side) did not report completion: $(cat "$WORK/run-$side.out")"
  [ -s "$state/runs/42/checkpoint.json" ] || fail "run ($side) produced no checkpoint artifact"
  grep -Eq '"next_seed_index": *16' "$state/runs/42/checkpoint.json" \
    || fail "run ($side) checkpoint is not past the last seed"
  normalize "$state" <"$WORK/run-$side.out" >"$WORK/run-$side.norm"
done
cmp -s "$WORK/state-a/runs/42/checkpoint.json" "$WORK/state-b/runs/42/checkpoint.json" \
  || fail "checkpoints differ between identical runs (non-deterministic)"
cmp -s "$WORK/run-a.norm" "$WORK/run-b.norm" \
  || fail "run output differs between identical runs: $(diff "$WORK/run-a.norm" "$WORK/run-b.norm")"

# A resume of a finished run must be a no-op success, not a restart.
bin run start --preset smoke --seeds 16 --budget 16 --run-id 42 --resume \
  --output "$WORK/state-a" >"$WORK/resume.out" 2>&1 || fail "resume of a completed run failed: $(cat "$WORK/resume.out")"

# ── export ─────────────────────────────────────────────────────────────────
step "export (corpus -> archive -> import -> archive)"
bin corpus export "$DATA/corpus.json" --out "$WORK/archive-1.json" --tag e2e >"$WORK/export-1.out" \
  || fail "corpus export failed"
[ -s "$WORK/archive-1.json" ] || fail "corpus export produced no archive artifact"
bin corpus export "$DATA/corpus.json" --out "$WORK/archive-2.json" --tag e2e >/dev/null \
  || fail "second corpus export failed"
cmp -s "$WORK/archive-1.json" "$WORK/archive-2.json" || fail "archive export is not deterministic"
grep -q "exported 3 seed(s)" "$WORK/export-1.out" || fail "unexpected export summary: $(cat "$WORK/export-1.out")"

bin corpus import "$WORK/archive-1.json" --into "$WORK/imported.json" >"$WORK/import-1.out" \
  || fail "corpus import failed"
grep -q "^3 added, 0 dup" "$WORK/import-1.out" || fail "import did not add all seeds: $(cat "$WORK/import-1.out")"
bin corpus import "$WORK/archive-1.json" --into "$WORK/imported.json" >"$WORK/import-2.out" \
  || fail "re-import failed"
grep -q "^0 added, 3 dup" "$WORK/import-2.out" || fail "re-import was not idempotent: $(cat "$WORK/import-2.out")"

archive_id() { sed -n 's/.*archive id \([0-9a-f]\{64\}\).*/\1/p' "$1"; }
bin corpus export "$WORK/imported.json" --out "$WORK/archive-3.json" --tag e2e >"$WORK/export-3.out" \
  || fail "export of the imported corpus failed"
[ -n "$(archive_id "$WORK/export-1.out")" ] || fail "no archive id in export output"
[ "$(archive_id "$WORK/export-1.out")" = "$(archive_id "$WORK/export-3.out")" ] \
  || fail "export -> import -> export changed the archive id"

# ── replay ─────────────────────────────────────────────────────────────────
step "replay (bundle, shrunk bundle, tampered bundle)"
bin replay seed "$DATA/bundle.json" >"$WORK/replay-1.out" 2>&1 || fail "replay of the committed bundle failed: $(cat "$WORK/replay-1.out")"
grep -q "^replay matched" "$WORK/replay-1.out" || fail "replay did not match: $(cat "$WORK/replay-1.out")"

bin shrink "$DATA/bundle.json" "$WORK/shrunk.json" >/dev/null || fail "shrink failed"
[ -s "$WORK/shrunk.json" ] || fail "shrink produced no artifact"
bin replay seed "$WORK/shrunk.json" >"$WORK/replay-2.out" 2>&1 || fail "replay of the shrunk bundle failed: $(cat "$WORK/replay-2.out")"
grep -q "^replay matched" "$WORK/replay-2.out" || fail "shrunk bundle did not replay to the same signature"

bin bundle export-rust "$DATA/bundle.json" -o "$WORK/repro.rs" >/dev/null || fail "bundle export-rust failed"
grep -q "#\[test\]" "$WORK/repro.rs" || fail "exported reproducer has no #[test]"

sed 's/"signature_hash": [0-9]*/"signature_hash": 1/' "$DATA/bundle.json" >"$WORK/tampered.json"
if bin replay seed "$WORK/tampered.json" >"$WORK/replay-3.out" 2>&1; then
  fail "a tampered bundle replayed as a match"
fi
grep -q "replay mismatch" "$WORK/replay-3.out" || fail "tampered bundle failed without a mismatch report: $(cat "$WORK/replay-3.out")"

echo "e2e OK"
