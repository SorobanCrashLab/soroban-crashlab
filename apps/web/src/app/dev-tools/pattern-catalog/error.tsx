'use client';

import RouteErrorFallback from '../../../components/error/RouteErrorFallback';

/** Route boundary for `/dev-tools/pattern-catalog`. */
export default function SegmentDevToolsPatternCatalogError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return <RouteErrorFallback error={error} reset={reset} route="/dev-tools/pattern-catalog" />;
}
