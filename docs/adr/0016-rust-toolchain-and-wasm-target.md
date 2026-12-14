# ADR 0016: Pinned Rust toolchain and `wasm32v1-none`

**Status:** Accepted
**Date:** 2026-12-14

## Context

The repository had no `rust-toolchain.toml`. The default local toolchain was
Rust 1.81.0, which cannot build the workspace (`base64ct`/`zeroize_derive`
require edition2024). `scripts/contracts/build-soroban-example.sh` used
`cargo build --target wasm32-unknown-unknown`. Official Soroban documentation
states that only `wasm32v1-none` is supported by the runtime, that
`wasm32-unknown-unknown` breaks on Rust 1.82+, and that contracts must be built
with `stellar contract build`.

## Problem

A fresh contributor following the documented commands could not build the
contract, and CI had no WASM build step at all.

## Options considered

1. Pin the toolchain and switch to the official build command.
2. Keep `wasm32-unknown-unknown` and pin Rust 1.81 forever.
3. Upgrade soroban-sdk 22 → 30 immediately and migrate everything at once.

## Decision

Add `rust-toolchain.toml` pinning Rust 1.95.0 with `rustfmt`, `clippy` and the
`wasm32v1-none` target. Change the build script to call `stellar contract build`.
Pin stellar CLI 26.1.0 in CI. Keep the SDK at 22.x for now and treat the 30.x
migration as a separate ADR with compatibility tests.

## Consequences

- **Positive:** Documented commands work from a clean checkout; CI builds the
  same target the runtime accepts; reproducibility evidence already used 1.95.0.
- **Negative:** Contributors need a newer Rust and the Stellar CLI installed.
- **Mitigations:** Document both in README and CONTRIBUTING; the build script
  fails with a clear message when the CLI is absent.

## Alternatives rejected

Option 2 freezes the project against the runtime target. Option 3 changes host
error mapping, the WASM fixture and replay signatures at the same time as
toolchain work, making failures hard to attribute.

## Verification

`rustc -V` in the repo reports 1.95.0. `bash scripts/contracts/build-soroban-example.sh`
produced a 7,542-byte WASM with 16 exports and a recorded SHA-256.
`.github/workflows/wasm.yml` repeats both steps on every PR.
