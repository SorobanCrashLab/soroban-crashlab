# Lighthouse LCP / INP baselines

`apps/web/lighthouse-baselines.json` holds, per form factor (desktop, mobile) and
critical route (`/`, `/runs`, `/replay/[id]`), a **budget** (hard ceiling) and a
**baseline** (last reviewed measurement) for LCP and INP. The `lighthouse.yml`
job runs `node scripts/lighthouse-budgets.mjs` on the LHRs LHCI collected and
fails when:

- a metric exceeds its **budget**;
- a metric is more than `tolerances.<metric>.regressionPct` above its **baseline**;
- a route/metric listed in the file was **not measured** (a skipped route is a failure).

The result is also written to the job summary.

## INP

Lighthouse navigation runs cannot measure INP. The gate reads
`interaction-to-next-paint` when the report has it and otherwise uses
`total-blocking-time` as the lab proxy; reports label this `INP (TBT proxy)`.
A `baselineMs` of `null` means "not yet measured": only the budget applies.

## Review process

Baselines are reviewable because every change is a diff to one JSON file, and
`.github/CODEOWNERS` requires an owner's approval for it.

1. Download the `lighthouse-*` artifacts from a green run on your branch (or run
   `pnpm lhci` locally for both configs).
2. Improvement or first measurement:
   `node scripts/lighthouse-budgets.mjs --update --reason "why it got faster"`.
3. Accepted regression (new feature, justified): add `--allow-increase`; the
   reason must say why the cost is worth it. The script refuses a baseline above
   its budget even then; raising a **budget** is a hand edit that reviewers see.
4. The update appends to `history` (date, reason, per-metric from/to). Commit the
   JSON and explain it in the PR.

Never lower a budget or raise a baseline to make CI green without a reason a
reviewer can accept.
