// Canonical form for route view state (#2277): sorts keys and omits defaulted
// values so equivalent states produce identical URLs. Also refuses to carry
// keys that exist only to poison an object merge (#2617).
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function canonicalize<T extends Record<string, unknown>>(value: T, defaults: T): Partial<T> {
  const sortedKeys = Object.keys(value)
    .filter((key) => !UNSAFE_KEYS.has(key))
    .sort() as Array<keyof T>;
  const result: Partial<T> = {};

  for (const key of sortedKeys) {
    if (JSON.stringify(value[key]) !== JSON.stringify(defaults[key])) {
      result[key] = value[key];
    }
  }

  return result;
}
