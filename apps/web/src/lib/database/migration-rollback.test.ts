/**
 * Up/down round-trip harness (#2592): every registered migration is applied,
 * rolled back and re-applied against a real temporary sidecar file.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MigrationRunner, fileMigrationStore, type MigrationState } from './migration-runner';
import { ALL_MIGRATIONS } from './migrations/index';

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'crashlab-mig-'));
  file = path.join(dir, 'crashlab.db.migrations.json');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Schema-relevant view of state: everything except wall-clock timestamps. */
const shape = (s: MigrationState) => ({
  schemaVersion: s.schemaVersion,
  applied: s.applied.map((a) => ({ id: a.id, name: a.name, checksum: a.checksum })),
  kvRevisions: s.kvRevisions,
});

const fresh = () => new MigrationRunner(ALL_MIGRATIONS, fileMigrationStore(file));
const load = () => fileMigrationStore(file).load();

describe('migration rollback round-trip', () => {
  it('every registered migration defines down()', () => {
    for (const m of ALL_MIGRATIONS) expect(m.down, `migration ${m.id} has no down()`).toBeTypeOf('function');
  });

  it('rolling back each migration restores exactly the schema that preceded it', async () => {
    const runner = fresh();
    const snapshots: ReturnType<typeof shape>[] = [shape(await load())]; // pristine
    // Apply one at a time by growing the registry prefix, snapshotting after each.
    for (let n = 1; n <= ALL_MIGRATIONS.length; n++) {
      await new MigrationRunner(ALL_MIGRATIONS.slice(0, n), fileMigrationStore(file)).up();
      snapshots.push(shape(await load()));
    }
    // Walk back down: after each down() the persisted state equals the earlier snapshot.
    for (let n = ALL_MIGRATIONS.length - 1; n >= 0; n--) {
      await runner.down();
      expect(shape(await load())).toEqual(snapshots[n]);
    }
  });

  it('full cycle up → down-to-empty → up is repeatable and ends identical', async () => {
    const runner = fresh();
    const first = shape(await runner.up());
    for (let i = 0; i < ALL_MIGRATIONS.length; i++) await runner.down();
    expect(shape(await load())).toEqual({ schemaVersion: -1, applied: [], kvRevisions: {} });
    expect(shape(await runner.up())).toEqual(first);
    // Run the whole cycle a third time against a brand-new runner instance.
    for (let i = 0; i < ALL_MIGRATIONS.length; i++) await fresh().down();
    expect(shape(await fresh().up())).toEqual(first);
  });

  it('running up twice and down on an empty store are no-ops', async () => {
    const once = shape(await fresh().up());
    expect(shape(await fresh().up())).toEqual(once);
    const empty = new MigrationRunner(ALL_MIGRATIONS, fileMigrationStore(path.join(dir, 'empty.json')));
    expect(shape(await empty.down())).toEqual({ schemaVersion: -1, applied: [], kvRevisions: {} });
  });

  it('preserves data the migrations do not own across rollback and re-apply', async () => {
    const store = fileMigrationStore(file);
    const runner = fresh();
    const state = await runner.up();
    // Operator/driver data written after migrating (key families outside the registry).
    state.kvRevisions['webhooks'] = 'v7';
    state.kvRevisions['custom-ext'] = 'keep-me';
    await store.save(state);

    await runner.down(); // rolls back 001
    expect((await load()).kvRevisions).toMatchObject({ runs: 'v1', webhooks: 'v7', 'custom-ext': 'keep-me' });
    await runner.down(); // rolls back 000
    const bottom = await load();
    expect(bottom.kvRevisions).toEqual({ webhooks: 'v7', 'custom-ext': 'keep-me' });
    await runner.up();
    expect((await load()).kvRevisions).toMatchObject({ runs: 'v2', webhooks: 'v7', 'custom-ext': 'keep-me' });
  });

  it('a rollback that throws leaves the persisted state untouched', async () => {
    await fresh().up();
    const before = await readFile(file, 'utf8');
    const broken = ALL_MIGRATIONS.map((m, i) =>
      i === ALL_MIGRATIONS.length - 1 ? { ...m, down: async () => { throw new Error('down failed'); } } : m,
    );
    await expect(new MigrationRunner(broken, fileMigrationStore(file)).down()).rejects.toThrow('down failed');
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it('refuses to roll back a migration with no down()', async () => {
    const noDown = ALL_MIGRATIONS.map((m, i) => (i === ALL_MIGRATIONS.length - 1 ? { ...m, down: undefined } : m));
    await fresh().up();
    await expect(new MigrationRunner(noDown, fileMigrationStore(file)).down()).rejects.toThrow(/does not support rollback/);
    expect((await load()).applied).toHaveLength(ALL_MIGRATIONS.length);
  });
});
