'use client';

import RouteErrorFallback from '../../../../components/error/RouteErrorFallback';

/** Route boundary for `/incidents/[id]/postmortem`. */
export default function SegmentIncidentsIdPostmortemError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return <RouteErrorFallback error={error} reset={reset} route="/incidents/[id]/postmortem" />;
}
