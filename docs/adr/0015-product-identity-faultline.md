# ADR 0015: Product identity — Soroban Faultline

**Status:** Accepted
**Date:** 2026-12-14

## Context

The project was published as "Soroban CrashLab". The owner asked for a more
organic, memorable and technically appropriate name after an audit showed that
the repository's public claims ran ahead of its verified behaviour. A name that
suggests automatic vulnerability discovery would make that gap worse.

## Problem

Pick a name that reads as developer infrastructure, describes adversarial
testing without promising security guarantees, and is distinctive in the
Stellar/Soroban space. Generic marketing names were explicitly excluded.

## Options considered

Nine candidates were evaluated: Faultline, Tinderbox, Kiln, Sabot, Rig, Bruise,
Crashbox, Seismograph and Wedge. Anvil, Crater, Forge and Crucible were rejected
for collisions with Foundry, the Rust compiler regression tool, and common
security tooling. GitHub search was actually run for three candidates:
`faultline` (751 repos), `kiln` (2,800) and `tinderbox` (160). Domain checks were
inconclusive and are not claimed.

## Decision

Adopt **Soroban Faultline**, repository slug `soroban-faultline` when the rename
is performed. Keep every existing path and URL unchanged during the
transformation. Until the name was approved, new internal documents used the
codename *Project Kestrel*.

## Consequences

- **Positive:** Short, sayable, CLI-friendly; a fault line is precisely where a
  material breaks under stress, which matches the tool's job.
- **Negative:** A generic engineering term with many unrelated repositories;
  full-name qualification is needed in search results.
- **Mitigations:** Always write "Soroban Faultline" in public docs; do not claim
  a GitHub or domain name is available until verified at rename time.

## Alternatives rejected

Tinderbox (strong testing heritage but Firefox-build association and longer to
type), Kiln (excellent CLI name but heavily used), and the remaining candidates
with weaker meaning or unverified collisions.

## Verification

No code enforcement. Compliance is a documentation review item: the README and
new docs use the approved name; old paths remain by design.
