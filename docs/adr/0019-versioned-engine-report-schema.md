# ADR 0019: Versioned engine report schema

**Status:** Proposed
**Date:** 2026-12-14

## Context

The Rust engine has no HTTP server and never sends results to the web app. The
dashboard's API routes proxy to an external backend only when configured;
otherwise they serve deterministic TypeScript fixtures from
`apps/web/src/fixtures/runs.ts`. There is no shared type or schema between the
two stacks.

## Problem

A user cannot take a real campaign result and see it in the dashboard. Mock data
and real results are structurally similar but semantically unrelated, so a
reader can mistake one for the other.

## Options considered

1. Add an HTTP server to the Rust engine and have it POST results to Next.js.
2. Define a versioned JSON report document emitted by the CLI and imported by
   the Next.js API route, with schema validation at the boundary.
3. Generate TypeScript fixtures from Rust at build time and keep them as the
   only data source.

## Decision

Option 2, proposed. Add a versioned report schema owned by `crashlab-core`, a
`crashlab report --format json` command that emits it, and an import path in the
Next.js API that validates the document before serving it. The dashboard must
show a persistent "MOCK DATA" marker whenever no real report is loaded.

## Consequences

- **Positive:** No network service to operate; one auditable document format;
  additive change to existing API responses.
- **Negative:** Requires coordination of schema versions across Rust and
  TypeScript; an N-1 compatibility policy is needed.
- **Mitigations:** Publish the schema under `docs/reference/`, keep a version
  field, validate on both sides, and test with a real CLI-produced document.

## Alternatives rejected

Option 1 adds service operational burden and a new trust boundary. Option 3
would keep the dashboard fictional even when real results exist.

## Verification

This ADR is Proposed. It is accepted only when an end-to-end test imports a
CLI-produced report and the dashboard renders the same numbers.
