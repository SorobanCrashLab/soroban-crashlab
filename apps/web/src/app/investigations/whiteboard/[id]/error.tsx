'use client';

import RouteErrorFallback from '../../../../components/error/RouteErrorFallback';

/** Route boundary for `/investigations/whiteboard/[id]`. */
export default function SegmentInvestigationsWhiteboardIdError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return <RouteErrorFallback error={error} reset={reset} route="/investigations/whiteboard/[id]" />;
}
