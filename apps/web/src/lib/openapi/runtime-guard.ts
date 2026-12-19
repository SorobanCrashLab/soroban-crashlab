import { ROUTE_REGISTRY } from './registry';
import { buildOpenApiSpec } from './spec';

export interface OpenApiDrift {
  undocumentedRoutes: string[];
  missingFromSpec: string[];
}

/**
 * Compare actual route handlers against the committed OpenAPI registry/spec.
 * Used by server-side routes and CI tests to detect drift (#2544).
 */
export function detectOpenApiDrift(actualRoutes: string[]): OpenApiDrift {
  const registryKeys = new Set(ROUTE_REGISTRY.map((e) => `${e.method} ${e.path}`));
  const spec = buildOpenApiSpec();
  const specKeys = new Set<string>();
  for (const [p, methods] of Object.entries(spec.paths)) {
    for (const m of Object.keys(methods as Record<string, unknown>)) {
      specKeys.add(`${m.toUpperCase()} ${p}`);
    }
  }

  const undocumentedRoutes = actualRoutes.filter((r) => !registryKeys.has(r) || !specKeys.has(r));
  const missingFromSpec = [...registryKeys].filter((r) => !specKeys.has(r));
  return { undocumentedRoutes, missingFromSpec };
}

export function assertOpenApiRoutesDocumented(actualRoutes: string[]): void {
  const drift = detectOpenApiDrift(actualRoutes);
  if (drift.undocumentedRoutes.length > 0 || drift.missingFromSpec.length > 0) {
    const parts: string[] = [];
    if (drift.undocumentedRoutes.length > 0) {
      parts.push(`Undocumented routes: ${drift.undocumentedRoutes.join(', ')}`);
    }
    if (drift.missingFromSpec.length > 0) {
      parts.push(`Registry routes missing from spec: ${drift.missingFromSpec.join(', ')}`);
    }
    throw new Error(`OpenAPI drift detected: ${parts.join(' | ')}`);
  }
}
