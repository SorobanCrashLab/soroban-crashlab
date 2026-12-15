#!/usr/bin/env bash
# Build the example Soroban contract with the official toolchain.
#
# Contracts must be built with `stellar contract build`: it selects the
# `wasm32v1-none` target and applies the build settings the Soroban runtime
# requires. Raw `cargo build --target wasm32-unknown-unknown` is not supported.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MANIFEST="$ROOT_DIR/contracts/soroban-example/Cargo.toml"
OUTPUT_DIR="$ROOT_DIR/contracts/target/wasm32v1-none/release"

if ! command -v stellar >/dev/null 2>&1; then
  echo "error: stellar CLI is required; see https://developers.stellar.org/docs/build/apps/quickstart" >&2
  exit 1
fi

echo "Building soroban-example with stellar contract build..."
stellar contract build --manifest-path "$MANIFEST"

WASM="$OUTPUT_DIR/soroban_example.wasm"
if [[ ! -f "$WASM" ]]; then
  echo "error: expected artifact not found at $WASM" >&2
  exit 1
fi

echo "Build complete: $WASM"
echo "Set CRASHLAB_CONTRACT_WASM=$WASM to execute it in the host runner."
