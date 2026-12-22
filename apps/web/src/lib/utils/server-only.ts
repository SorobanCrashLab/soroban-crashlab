/*
 * Server-only utilities boundary.
 *
 * Import from this module (or from `./server/*`) only in server contexts
 * (route handlers, server components, scripts). Browser bundles must not
 * import this module.
 */

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
if (isBrowser) {
  throw new Error('server-only utility imported in browser bundle');
}

export function getProcessEnv(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}
