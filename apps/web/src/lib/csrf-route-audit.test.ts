import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CSRF_EXEMPTIONS } from './csrf-exemptions';

const API_ROOT = join(__dirname, '..', 'app', 'api');
const MUTATION = /export\s+(?:async\s+function|const)\s+(POST|PUT|PATCH|DELETE)\b/g;
const GUARD = /withCsrf(?:Guard|Protection)|enforceCsrf/;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return routeFiles(p);
    return name === 'route.ts' ? [p] : [];
  });
}

interface Audited { route: string; methods: string[]; guarded: boolean }

function audit(): Audited[] {
  return routeFiles(API_ROOT).flatMap((file) => {
    const src = readFileSync(file, 'utf8');
    const methods = [...src.matchAll(MUTATION)].map((m) => m[1]);
    if (methods.length === 0) return [];
    const route = '/api/' + relative(API_ROOT, file).split(sep).slice(0, -1).join('/');
    return [{ route, methods, guarded: GUARD.test(src) }];
  });
}

describe('CSRF route audit (#2577)', () => {
  const routes = audit();

  it('finds the mutating routes (guards against a broken scanner)', () => {
    expect(routes.length).toBeGreaterThan(50);
    expect(routes.some((r) => r.route === '/api/campaigns' && r.guarded)).toBe(true);
  });

  it('every mutating route is CSRF-guarded or has an explicit exemption', () => {
    const unprotected = routes
      .filter((r) => !r.guarded && !(r.route in CSRF_EXEMPTIONS))
      .map((r) => `${r.methods.join('|')} ${r.route}`);
    expect(unprotected, 'wrap with withCsrfGuard or add to csrf-exemptions.ts with a reason').toEqual([]);
  });

  it('exemptions are not stale: each listed route exists, mutates, and is unguarded', () => {
    const byRoute = new Map(routes.map((r) => [r.route, r]));
    const stale = Object.keys(CSRF_EXEMPTIONS).filter((route) => {
      const r = byRoute.get(route);
      return !r || r.guarded;
    });
    expect(stale).toEqual([]);
  });

  it('exemption reasons are from the closed set', () => {
    for (const reason of Object.values(CSRF_EXEMPTIONS)) {
      expect(['bearer-or-signed', 'legacy-unmigrated']).toContain(reason);
    }
  });
});
