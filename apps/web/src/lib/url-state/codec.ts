// URL-state codec (#2277). Generalizes the runs-only compressed codec in
// apps/web/src/app/url-state-codec.ts. Hardened for hostile query params (#2617):
// missing/malformed/malicious input resolves to schema defaults instead of
// throwing, and oversized payloads are refused before parsing.
import { canonicalize } from "./canonicalize";
import { applyMigration } from "./migrations";
import type { RouteViewSchema } from "./schema";

/** Upper bound on the encoded state blob — a shareable view is never this big. */
export const MAX_ENCODED_STATE_LENGTH = 8_192;

/** Version values beyond this are treated as malformed, not "very future". */
export const MAX_SCHEMA_VERSION = 1_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Removes keys that would poison a downstream merge (`__proto__`, `prototype`,
 * `constructor`) wherever they appear in the decoded payload, nested included.
 * Returns the same reference when there is nothing to strip.
 */
export function stripUnsafeKeys(value: unknown, depth = 0): unknown {
  if (depth > 8 || !isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  let changed = false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "__proto__" || key === "prototype" || key === "constructor") {
      changed = true;
      continue;
    }
    const safeChild = stripUnsafeKeys(child, depth + 1);
    if (safeChild !== child) changed = true;
    out[key] = safeChild;
  }
  return changed ? out : value;
}

export function encodeRouteView<T extends Record<string, unknown>>(
  routeId: string,
  config: RouteViewSchema<T>,
  value: T,
): string {
  const canonical = canonicalize(value, config.defaults);
  const params = new URLSearchParams();
  params.set("v", String(config.version));
  // `s` is percent-encoded once with encodeURIComponent and appended raw so
  // that URLSearchParams.toString() cannot double-encode `%`, `+`, `&` etc.
  return `${params.toString()}&s=${encodeURIComponent(JSON.stringify(canonical))}`;
}

export function decodeRouteView<T>(
  routeId: string,
  config: RouteViewSchema<T>,
  search: string | URLSearchParams,
): T {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const versionStr = params.get("v");
  const encoded = params.get("s");

  // No state carried: the defaults are the safe answer, not a crash.
  if (!versionStr || !encoded) return config.defaults;

  // Bound the work before touching decoders or JSON: a hostile `s` of
  // arbitrary size must not turn into arbitrary parsing time.
  if (encoded.length > MAX_ENCODED_STATE_LENGTH) return config.defaults;

  try {
    // `params.get("s")` already percent-decoded the value once. Do not run
    // decodeURIComponent again: `%` characters in the payload would be
    // consumed as escapes and turn valid input into defaults.
    let raw: unknown = JSON.parse(encoded);
    if (!isPlainObject(raw)) return config.defaults;

    const version = Number(versionStr);
    if (
      !Number.isFinite(version) ||
      version < 1 ||
      version > MAX_SCHEMA_VERSION ||
      !Number.isInteger(version)
    ) {
      return config.defaults;
    }

    raw = stripUnsafeKeys(raw);
    if (version < config.version) {
      raw = applyMigration(routeId, version, raw as Record<string, unknown>);
    }

    const parsed = config.schema.safeParse({ ...config.defaults, ...(raw as Record<string, unknown>) });
    // A payload the schema rejects — wrong types, out-of-range values, extra
    // junk — resolves to defaults rather than surfacing hostile input.
    return parsed.success ? parsed.data : config.defaults;
  } catch {
    return config.defaults;
  }
}
