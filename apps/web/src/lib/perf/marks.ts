/**
 * User Timing helpers for route/component flows.
 *
 * `performance` is absent during server rendering and in some non-browser
 * scripts; every helper degrades to a no-op / zero duration instead of throwing
 * so instrumentation never changes the behaviour of the measured flow.
 */
"use client";

export interface Measurement<T> {
  value: T;
  /** Elapsed milliseconds, or 0 when the User Timing API is unavailable. */
  durationMs: number;
}

export function markStart(name: string): void {
  if (typeof performance === "undefined") return;
  performance.mark(`${name}:start`);
}

export function markEnd(name: string): number | null {
  if (typeof performance === "undefined") return null;
  performance.mark(`${name}:end`);
  try {
    const measurement = performance.measure(name, `${name}:start`, `${name}:end`);
    return measurement.duration;
  } catch {
    return null;
  }
}

/** Removes the start/end marks and measurement left behind by one flow. */
export function clearMarks(name: string, measurementName = name): void {
  if (typeof performance === "undefined") return;
  performance.clearMarks(`${name}:start`);
  performance.clearMarks(`${name}:end`);
  performance.clearMeasures(measurementName);
}

/** Runs `fn`, bracketing it with User Timing marks, and returns its result. */
export function measureSync<T>(name: string, fn: () => T): Measurement<T> {
  markStart(name);
  try {
    const value = fn();
    const durationMs = markEnd(name) ?? 0;
    return { value, durationMs };
  } catch (error) {
    markEnd(name);
    throw error;
  }
}

/** Async variant of `measureSync`; the end mark is recorded even on rejection. */
export async function measureAsync<T>(name: string, fn: () => Promise<T>): Promise<Measurement<T>> {
  markStart(name);
  try {
    const value = await fn();
    const durationMs = markEnd(name) ?? 0;
    return { value, durationMs };
  } catch (error) {
    markEnd(name);
    throw error;
  }
}
