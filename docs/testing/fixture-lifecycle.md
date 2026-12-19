# Fixture lifecycle checks

`crashlab fixture lifecycle <manifest.json> [--fixtures-dir <dir>]` verifies that every
committed fixture still works on the current engine. It never stops at the first
problem and exits `0` (ok, warnings allowed), `1` (errors) or `2` (manifest unreadable).

| Issue | Severity |
| --- | --- |
| Fixture listed in the manifest but missing on disk | error |
| `*.json` on disk not listed in the manifest | error |
| sha256 checksum mismatch | error |
| Fixture no longer replays to its recorded outcome (e.g. failure class changed) | error |
| Manifest engine schema unsupported / manifest invalid | error |
| Recorded `engine_version` has drifted by a **major** version | error |
| Minor/patch `engine_version` drift, or an entry without a checksum | warning |

Run it from `contracts/`: `cargo run --bin crashlab -- fixture lifecycle crashlab-core/fixtures/manifest.json`.
CI runs it in `regression-suite.yml`. When you change a fixture, update its checksum and
`properties.engine_version` in `fixtures/manifest.json` in the same commit.
