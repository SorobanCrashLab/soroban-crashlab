# CLI end-to-end workflow tests

`contracts/crashlab-core/tests/e2e/cli_workflow.sh` drives the real `crashlab` binary
through build, run, export and replay using a temp state dir and fixed seeds, and checks
that the run is deterministic, artifacts exist and replay matches (and rejects a tampered
bundle). `cargo test -p crashlab-core --test cli_e2e_workflow` runs it (unix) and also proves
the script fails against a broken binary. Manually:
`CRASHLAB_BIN=path/to/crashlab sh contracts/crashlab-core/tests/e2e/cli_workflow.sh`.
