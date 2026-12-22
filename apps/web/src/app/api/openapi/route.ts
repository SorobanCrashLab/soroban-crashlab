import { NextResponse } from 'next/server';
import { serializeOpenApiSpec } from '@/lib/openapi/spec';
import { assertOpenApiRoutesDocumented } from '@/lib/openapi/runtime-guard';
import { ROUTE_REGISTRY } from '@/lib/openapi/registry';

export async function GET() {
  // Runtime guard: fail if registry routes and generated spec drift (#2544).
  assertOpenApiRoutesDocumented(ROUTE_REGISTRY.map((e) => `${e.method} ${e.path}`));

  // Served as pre-serialized bytes so the response is byte-identical to the
  // committed openapi.json the CI gate diffs (#1831).
  return new NextResponse(serializeOpenApiSpec(), {
    headers: { 'content-type': 'application/json' },
  });
}
