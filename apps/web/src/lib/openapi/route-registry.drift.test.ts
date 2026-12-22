/**
 * lib/openapi/route-registry.drift.test — spec-drift check (#1670, #2544).
 * Fails if a route handler exists without a registry entry, or if the
 * generated spec is not valid OpenAPI 3.1 (info/paths/components present).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROUTE_REGISTRY } from './registry';
import { buildOpenApiSpec, OPENAPI_VERSION } from './spec';
import { assertOpenApiRoutesDocumented } from './runtime-guard';

function discoverRouteHandlers(): string[] {
  const apiRoot = path.join(process.cwd(), 'src', 'app', 'api');
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name === 'route.ts') {
        const rel = path.relative(apiRoot, dir).split(path.sep).join('/');
        const routePath = (`/api/${rel}`)
          .replace(/\/+/g, '/')
          .replace(/\[\.\.\.(.+?)\]/g, '{$1}')
          .replace(/\[(.+?)\]/g, '{$1}');
        const src = fs.readFileSync(full, 'utf8');
        for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
          const re = new RegExp(`export\\s+async\\s+function\\s+${method}\\b|export\\s+const\\s+${method}\\b`);
          if (re.test(src)) out.push(`${method} ${routePath}`);
        }
      }
    }
  };
  walk(apiRoot);
  return out.sort();
}

describe('openapi route registry drift', () => {
  it('covers every actual route handler on disk', () => {
    const keys = new Set(ROUTE_REGISTRY.map((e) => `${e.method} ${e.path}`));
    const actual = discoverRouteHandlers();
    const missing = actual.filter((route) => !keys.has(route));
    expect(missing, `undocumented route handlers (add to ROUTE_REGISTRY):\n${missing.join('\n')}`).toEqual([]);
  });

  it('does not contain registry entries without a real handler', () => {
    const actual = new Set(discoverRouteHandlers());
    const stale = ROUTE_REGISTRY.map((e) => `${e.method} ${e.path}`).filter((k) => !actual.has(k));
    expect(stale, `registry entries with no matching route handler:\n${stale.join('\n')}`).toEqual([]);
  });

  it('builds a valid OpenAPI 3.1 document', () => {
    const spec = buildOpenApiSpec();
    expect(spec.openapi).toBe(OPENAPI_VERSION);
    expect(spec.info.title).toMatch(/CrashLab/);
    expect(Object.keys(spec.paths).length).toBeGreaterThan(20);
    expect(spec.components.securitySchemes.bearerAuth).toBeDefined();
    expect(spec.components.schemas.FuzzingRun).toBeDefined();
    expect(spec.components.schemas.SuccessEnvelope).toBeDefined();
  });

  it('includes every registered route in the generated spec', () => {
    const spec = buildOpenApiSpec();

    for (const route of ROUTE_REGISTRY) {
      const operation = spec.paths[route.path]?.[route.method.toLowerCase()];

      expect(
        operation,
        `missing ${route.method} ${route.path} from OpenAPI spec`,
      ).toBeDefined();
    }
  });

  it('runtime guard fails on undocumented routes', () => {
    expect(() => assertOpenApiRoutesDocumented(['GET /api/health', 'POST /api/secret-admin'])).toThrow(/undocumented/i);
    expect(() => assertOpenApiRoutesDocumented(discoverRouteHandlers())).not.toThrow();
  });
});
