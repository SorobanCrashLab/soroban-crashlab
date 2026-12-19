# Keyboard-only workflow suite

`apps/web/e2e/keyboard-workflows.spec.ts` completes upload (`/wasm-ingestion`), replay
(runs table + `/replay/[id]`) and triage (`/triage`) with `page.keyboard` only, asserting
Tab focus order, a visible focus ring (outline or box-shadow) on every stop, and that
Tab/Shift+Tab never trap. The OS file chooser cannot be driven, so the file input is reached
and ring-checked by keyboard and the file attached with `setInputFiles`.
Run: `pnpm --filter web exec playwright test e2e/keyboard-workflows.spec.ts`.
