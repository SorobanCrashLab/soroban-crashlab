"use client";

import React, { type ErrorInfo, type ReactNode } from 'react';
import { ErrorBoundary } from '@/components/ErrorBoundary';

/**
 * Per-region error scope for the geo map (#2478).
 *
 * If rendering one region's layer throws (bad or partial topology data), only
 * that region is replaced by a labelled degraded marker; the rest of the map
 * keeps rendering and the error does not propagate to the explorer.
 *
 * The map is an SVG, so the fallback is an SVG `<g>` by default. Pass
 * `variant="html"` when wrapping non-SVG content.
 */
export default function RegionErrorBoundary({
  region,
  children,
  variant = 'svg',
  onError,
  resetKeys,
}: {
  region: string;
  children: ReactNode;
  variant?: 'svg' | 'html';
  onError?: (region: string, error: Error, info: ErrorInfo) => void;
  /** When any of these change, the boundary resets (e.g. a new frame). */
  resetKeys?: unknown[];
}) {
  const label = `${region}: degraded, data unavailable`;
  const fallback =
    variant === 'svg' ? (
      <g role="img" aria-label={label} data-testid={`region-degraded-${region}`} data-region-status="error">
        <title>{label}</title>
      </g>
    ) : (
      <p role="status" className="text-xs text-amber-700 dark:text-amber-300" data-testid={`region-degraded-${region}`} data-region-status="error">
        {label}
      </p>
    );

  return (
    <ErrorBoundary fallback={fallback} resetKeys={resetKeys} onError={(error: Error, info: ErrorInfo) => onError?.(region, error, info)}>
      {children}
    </ErrorBoundary>
  );
}
