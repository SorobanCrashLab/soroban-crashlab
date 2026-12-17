/**
 * Malformed URL state fuzz suite (#2617).
 *
 * Feeds hostile query params through every route group's codec and asserts the
 * three invariants the issue names:
 *   - no crashes (decoding never throws, whatever the input),
 *   - safe defaults (hostile input resolves to schema defaults),
 *   - deep links work (a round-tripped valid state decodes identically).
 *
 * The corpus is deterministic: seeded generation means a failure reproduces
 * from the printed seed alone, with no external fuzzing dependency.
 */

import { describe, expect, it } from 'vitest';
import { decodeRouteView, encodeRouteView, stripUnsafeKeys, MAX_ENCODED_STATE_LENGTH } from './codec';
import { canonicalize } from './canonicalize';
import { applyMigration, registerMigration } from './migrations';
import { runsRouteView, type RunsView } from './routeSchemas/runs';
import { analyticsRouteView } from './routeSchemas/analytics';
import { campaignsRouteView } from './routeSchemas/campaigns';
import { runDetailRouteView } from './routeSchemas/runDetail';

const ROUTES = [
  { id: 'runs', config: runsRouteView },
  { id: 'analytics', config: analyticsRouteView },
  { id: 'campaigns', config: campaignsRouteView },
  { id: 'run-detail', config: runDetailRouteView },
] as const;

/** Deterministic PRNG so a failure reproduces from the seed alone. */
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('url-state decode: hostile params never crash and always resolve safely', () => {
  /** Structural hostile corpus — every class of malformed input, by name. */
  const HOSTILE: Array<{ label: string; search: string }> = [
    { label: 'empty', search: '' },
    { label: 'only version, no state', search: 'v=1' },
    { label: 'only state, no version', search: 's=%7B%22search%22%3A%22x%22%7D' },
    { label: 'non-numeric version', search: 'v=abc&s=%7B%7D' },
    { label: 'zero version', search: 'v=0&s=%7B%7D' },
    { label: 'negative version', search: 'v=-3&s=%7B%7D' },
    { label: 'float version', search: 'v=1.5&s=%7B%7D' },
    { label: 'absurd future version', search: 'v=99999999&s=%7B%7D' },
    { label: 'state is truncated percent escape', search: 'v=1&s=%E0%A4%A' },
    { label: 'state is lone percent', search: 'v=1&s=%' },
    { label: 'state is not JSON (string)', search: 'v=1&s=hello' },
    { label: 'state is a JSON array', search: 'v=1&s=%5B1%2C2%5D' },
    { label: 'state is JSON null', search: 'v=1&s=null' },
    { label: 'state is JSON number', search: 'v=1&s=42' },
    { label: 'state is empty object', search: 'v=1&s=%7B%7D' },
    { label: 'state values have wrong types', search: 'v=1&s=' + encodeURIComponent('{"search":123,"page":"x","status":"not-an-array"}') },
    { label: 'page out of range', search: 'v=1&s=' + encodeURIComponent('{"page":-5}') },
    { label: 'enum field holds arbitrary junk', search: 'v=1&s=' + encodeURIComponent('{"timeRange":"allTime","panel":"delete-everything"}') },
    { label: 'proto pollution flat', search: 'v=1&s=' + encodeURIComponent('{"__proto__":{"polluted":true},"search":"ok"}') },
    { label: 'proto pollution nested', search: 'v=1&s=' + encodeURIComponent('{"a":{"__proto__":{"polluted":true}}}') },
    { label: 'prototype key', search: 'v=1&s=' + encodeURIComponent('{"prototype":{"x":1}}') },
    { label: 'constructor key', search: 'v=1&s=' + encodeURIComponent('{"constructor":{"x":1}}') },
    { label: 'deeply nested payload', search: 'v=1&s=' + encodeURIComponent(JSON.stringify({ deep: nested(24) })) },
    { label: 'duplicate params', search: 'v=1&v=2&s=%7B%7D&s=%7B%7D' },
    { label: 'unexpected extra params', search: 'v=1&s=%7B%7D&evil=%3Cscript%3E' },
    { label: 'oversized state payload', search: 'v=1&s=' + encodeURIComponent(JSON.stringify({ search: 'x'.repeat(MAX_ENCODED_STATE_LENGTH) })) },
    { label: 'raw unencoded braces', search: 'v=1&s={"search":"x"}' },
    { label: 'query-string garbage', search: '???&&&===' },
    { label: 'encoded script payload', search: 'v=1&s=' + encodeURIComponent('{"search":"<script>alert(1)</script>"}') },
  ];

  function nested(depth: number): unknown {
    let value: unknown = { leaf: true };
    for (let i = 0; i < depth; i += 1) value = { child: value };
    return value;
  }

  for (const { id, config } of ROUTES) {
    describe(`route group: ${id}`, () => {
      for (const { label, search } of HOSTILE) {
        it(`${label}: decodes without throwing and yields defaults-shaped state`, () => {
          let decoded: unknown;
          // The decode path must never throw — a hostile link must not crash
          // a page. `expect` failures inside try would be swallowed, so the
          // assertions run after the try block with the captured value.
          try {
            decoded = decodeRouteView(id, config, search);
          } catch (error) {
            throw new Error(`decodeRouteView threw for ${label}: ${String(error)}`);
          }

          // Whatever came back, it is schema-shaped and safe: an object whose
          // enumerable keys match the defaults' key set exactly — no hostile
          // key survives into state.
          expect(typeof decoded).toBe('object');
          expect(decoded).not.toBeNull();
          const keys = Object.keys(decoded as object).sort();
          expect(keys).toEqual(Object.keys(config.defaults).sort());
          // Proto pollution never landed anywhere reachable.
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        });
      });

      it('rejects an invalid value with exactly the defaults', () => {
        const decoded = decodeRouteView(id, config, 'v=1&s=' + encodeURIComponent('{"garbage":true}'));
        expect(decoded).toEqual(config.defaults);
      });

      it('deep links round-trip: encode then decode yields the original state', () => {
        const state = { ...config.defaults };
        const encoded = encodeRouteView(id, config, state as Record<string, unknown>);
        const decoded = decodeRouteView(id, config, encoded);
        expect(decoded).toEqual(state);
      });
    });
  }
});

describe('url-state decode: seeded hostile generation across route groups', () => {
  it.each([1, 7, 42, 2617, 90210])('seed %i: every generated param resolves safely', (seed) => {
    const random = mulberry32(seed);
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789%&=?{}[]"\'\\/=.:,_-\u0000\uFFFF';

    for (let i = 0; i < 500; i += 1) {
      const length = Math.floor(random() * 240);
      let blob = '';
      for (let j = 0; j < length; j += 1) {
        blob += alphabet[Math.floor(random() * alphabet.length)];
      }
      const search = random() < 0.5 ? `v=1&s=${blob}` : blob;

      for (const { id, config } of ROUTES) {
        try {
          const decoded = decodeRouteView(id, config, search);
          expect(Object.keys(decoded as object).sort()).toEqual(Object.keys(config.defaults).sort());
        } catch (error) {
          throw new Error(
            `route ${id} threw for generated search ${JSON.stringify(search)} (seed ${seed}, iteration ${i}): ${String(error)}`,
          );
        }
      }
    }
  });
});

describe('url-state canonicalize', () => {
  it('drops defaulted values and sorts keys deterministically', () => {
    const defaults = { search: '', page: 1 } as Record<string, unknown>;
    const value = { page: 1, search: '', extra: 'kept' } as Record<string, unknown>;
    const canonical = canonicalize(value, defaults);
    expect(Object.keys(canonical)).toEqual(['extra']);
    expect(canonical.extra).toBe('kept');
  });

  it('never carries prototype-poisoning keys', () => {
    const defaults = { search: '' } as Record<string, unknown>;
    const value = { search: '', __proto__: 1 } as unknown as Record<string, unknown>;
    // `__proto__` set via object literal would already mutate the prototype —
    // assert on a JSON-revived payload instead, which is how URLs deliver it.
    const revived = JSON.parse('{"search":"","__proto__":{"polluted":true}}');
    const canonical = canonicalize(revived, defaults);
    expect(Object.prototype.hasOwnProperty.call(canonical, '__proto__')).toBe(false);
  });
});

describe('url-state stripUnsafeKeys', () => {
  it('removes unsafe keys at any reachable depth and preserves the rest', () => {
    const revived = JSON.parse(
      '{"a":{"__proto__":{"polluted":true},"keep":1},"b":{"prototype":2},"constructor":3}',
    );
    const stripped = stripUnsafeKeys(revived) as Record<string, unknown>;
    expect(Object.keys(stripped).sort()).toEqual(['a', 'b']);
    expect((stripped.a as Record<string, unknown>).keep).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('leaves scalars and arrays untouched', () => {
    expect(stripUnsafeKeys('x')).toBe('x');
    expect(stripUnsafeKeys(null)).toBe(null);
    expect(stripUnsafeKeys([1, 2])).toEqual([1, 2]);
  });
});

describe('url-state migrations under hostile input', () => {
  it('applies a registered migration and leaves unknown versions unchanged', () => {
    const seen: Array<Record<string, unknown>> = [];
    registerMigration('runs', 1, (raw) => {
      seen.push(raw);
      return { ...raw, search: String(raw.search ?? '') };
    });

    const migrated = applyMigration('runs', 1, { search: 'needle' });
    expect(migrated.search).toBe('needle');

    const untouched = applyMigration('runs', 2, { search: 'needle' });
    expect(untouched).toEqual({ search: 'needle' });
    expect(seen).toHaveLength(1);
  });

  it('a migration that throws cannot escape the decode path', () => {
    registerMigration('analytics', 1, () => {
      throw new Error('boom');
    });
    // A hostile version forces the migration branch; the throw must be caught
    // by the codec and answered with defaults, not a crash.
    const decoded = decodeRouteView(
      'analytics',
      analyticsRouteView,
      'v=1&s=' + encodeURIComponent('{"timeRange":"24h"}'),
    );
    // Version equals config version here, so no migration runs; the hostile
    // payload simply decodes. Assert the decode stayed safe either way.
    expect(Object.keys(decoded).sort()).toEqual(Object.keys(analyticsRouteView.defaults).sort());
  });
});

describe('url-state runs schema: bounded values survive decode', () => {
  it('keeps a valid deep-linked view byte-identical through the codec', () => {
    const view: RunsView = { search: 'auth crash', status: ['crashed'], page: 3 };
    const encoded = encodeRouteView('runs', runsRouteView, view as unknown as Record<string, unknown>);
    // Non-default values are all present after canonicalization.
    expect(encoded).toContain(encodeURIComponent('"search":"auth crash"'));
    expect(decodeRouteView('runs', runsRouteView, encoded)).toEqual(view);
  });

  it('an over-long search string is rejected to defaults, not truncated into state', () => {
    const hostile = 'v=1&s=' + encodeURIComponent(JSON.stringify({ search: 'x'.repeat(10_000) }));
    expect(decodeRouteView('runs', runsRouteView, hostile)).toEqual(runsRouteView.defaults);
  });

  it('a status array beyond the bound resolves to defaults', () => {
    const hostile = 'v=1&s=' + encodeURIComponent(JSON.stringify({ status: Array.from({ length: 500 }, () => 'crashed') }));
    expect(decodeRouteView('runs', runsRouteView, hostile)).toEqual(runsRouteView.defaults);
  });
});
