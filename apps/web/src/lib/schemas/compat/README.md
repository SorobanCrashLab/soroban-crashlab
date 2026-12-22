# Schema compatibility suite

The compatibility suite locks every Zod schema exported by `../api.ts`,
`../fees.ts`, and `../integrations/jira.ts`. It keeps one historical document
for each registered schema version and parses those documents against the
current contract.

## Layout

| File | Role |
|---|---|
| `history.ts` | Version registry, compatibility checks, and version-to-version migrations. |
| `fixtures/<schemaKey>.v<n>.json` | Representative wire document for a historical schema version. |
| `compatibility.test.ts` | Historical parsing, breaking-change, migration, registry, and fixture checks. |

Run it with:

```bash
pnpm --dir apps/web run test src/lib/schemas/compat/compatibility.test.ts
```

## What is enforced

1. Every schema export from the three target modules has a registry entry and
   historical fixture for every version. New exports cannot be left outside
   the suite.
2. Historical documents are migrated through each registered version step
   and must parse with the current schema. A breaking version marked in
   `SCHEMA_HISTORY` must have a migration registered in `SCHEMA_MIGRATIONS`;
   missing migrations fail the test.
3. Fixture tests prove the detector rejects an incompatible required field or
   narrowed enum. A migration case exercises transforming an old document
   before validating it against the new contract.
4. Version records must be ordered and gap-free, and fixture files must match
   the registry exactly.

## Version provenance

The schema histories were checked against:

```bash
git log --oneline -- apps/web/src/lib/schemas/api.ts \
  apps/web/src/lib/schemas/fees.ts \
  apps/web/src/lib/schemas/integrations/jira.ts
```

The API schemas were introduced in `fdfbca8` (2026-09-24). The artifact
metadata behavior changed in `27b6939` (2026-09-24); the campaign and webhook
record key types were made explicit in `2b8ba84` (2026-12-15), without
changing accepted document shapes. The fee insight schemas and envelopes were
introduced in `8dc782d` (2026-10-22), and the Jira request schema in
`d743609` (2026-09-25). Schemas with no later source revisions have a single
v1 entry.

Fixtures reproduce response and request documents that match the wire shape at
their recorded version. Where a source revision did not change the accepted
shape, the adjacent version fixtures intentionally validate the same document
shape under both versions.

## Recording a breaking change

Append a version record and add its historical fixture first. If the new
version intentionally rejects an older document, mark that version
`breaking: true` and register a function in `SCHEMA_MIGRATIONS` keyed by the
source version. The migration must transform the prior document into one
accepted by the next schema. The compatibility suite runs each migration step
for historical fixtures; it fails if a breaking version has no migration or
if the migrated document does not parse.
