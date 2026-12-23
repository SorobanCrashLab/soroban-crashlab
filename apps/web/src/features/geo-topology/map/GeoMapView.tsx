"use client";

import { useMemo, useState } from 'react';
import { clusterNodes, project, unlocatedNodes, type Cluster } from '@/lib/topology/clustering';
import { METRIC_LABELS, type Health, type MetricLayer, type TopologyFrame } from '@/lib/topology/normalize';
import { buildRegionLayers, degradedRegions, type RegionLayer } from '../layers/regionLayers';
import RegionErrorBoundary from './RegionErrorBoundary';

export const HEALTH_COLOR: Record<Health, string> = { healthy: '#059669', degraded: '#d97706', down: '#dc2626' };
const W = 800;
const H = 400;

/**
 * Offline-safe geo map: an equirectangular SVG with a graticule (no tile
 * server, so it works low-bandwidth). Nodes are grid-clustered by zoom; marker
 * radius encodes the selected metric and the ring colour encodes worst health.
 *
 * Each region is clustered and drawn inside its own error boundary (#2478):
 * a region with no topology data, no coordinates, or data that throws while
 * rendering is labelled as degraded instead of blanking the whole map.
 */
export default function GeoMapView({
  frame,
  layer,
  selectedId,
  onSelect,
  regions,
}: {
  frame: TopologyFrame;
  layer: MetricLayer;
  selectedId: string | null;
  onSelect: (nodeId: string | null) => void;
  /** Regions known across all frames; ones absent from `frame` are shown as degraded. */
  regions?: string[];
}) {
  const [zoom, setZoom] = useState(2);
  const [failedRegions, setFailedRegions] = useState<string[]>([]);
  const layers = useMemo(() => buildRegionLayers(frame, regions), [frame, regions]);
  const drawable = layers.filter((l) => l.status === 'ok');
  // Marker size is relative to the largest cluster across regions; computed
  // defensively so a bad region cannot break scaling for the others.
  const max = useMemo(() => {
    let m = 1e-9;
    for (const l of drawable) {
      try {
        for (const c of clusterNodes(l.nodes, zoom, layer)) if (Number.isFinite(c.value)) m = Math.max(m, c.value);
      } catch {
        // Rendered as degraded by its boundary below.
      }
    }
    return m;
  }, [drawable, zoom, layer]);
  const markerCount = useMemo(
    () =>
      drawable.reduce((sum, l) => {
        try {
          return sum + clusterNodes(l.nodes, zoom, layer).length;
        } catch {
          return sum;
        }
      }, 0),
    [drawable, zoom, layer],
  );
  const missing = unlocatedNodes(frame?.nodes ?? []);
  const degraded = degradedRegions(layers);

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-xs">
        <button type="button" onClick={() => setZoom((z) => Math.max(1, z - 1))} aria-label="Zoom out" className="rounded border px-2 py-0.5">−</button>
        <span aria-live="polite">Zoom {zoom}</span>
        <button type="button" onClick={() => setZoom((z) => Math.min(8, z + 1))} aria-label="Zoom in" className="rounded border px-2 py-0.5">+</button>
        <span className="text-zinc-500">{markerCount} markers · size = {METRIC_LABELS[layer]}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} role="group" aria-label="Geographic map of nodes" className="w-full rounded-md border border-zinc-200 bg-sky-50 dark:border-zinc-800 dark:bg-slate-900">
        {[-60, -30, 0, 30, 60].map((lat) => {
          const y = project(lat, 0, W, H).y;
          return <line key={`lat${lat}`} x1={0} x2={W} y1={y} y2={y} stroke="currentColor" opacity={0.1} />;
        })}
        {[-150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150].map((lon) => {
          const x = project(0, lon, W, H).x;
          return <line key={`lon${lon}`} x1={x} x2={x} y1={0} y2={H} stroke="currentColor" opacity={0.1} />;
        })}
        {drawable.map((l) => (
          <RegionErrorBoundary
            key={l.region}
            region={l.region}
            resetKeys={[frame, zoom, layer]}
            onError={(region) => setFailedRegions((prev) => (prev.includes(region) ? prev : [...prev, region]))}
          >
            <RegionMarkers
              layer={l}
              zoom={zoom}
              metric={layer}
              max={max}
              selectedId={selectedId}
              onSelect={onSelect}
              onZoomIn={() => setZoom((z) => Math.min(8, z + 2))}
            />
          </RegionErrorBoundary>
        ))}
      </svg>
      {(degraded.length > 0 || failedRegions.length > 0) && (
        <ul aria-label="Degraded regions" className="flex flex-wrap gap-2 text-xs">
          {degraded.map((l) => (
            <li key={l.region} data-testid={`region-status-${l.region}`} data-region-status={l.status} className="rounded bg-amber-100 px-2 py-0.5 text-amber-900 dark:bg-amber-900/40 dark:text-amber-100" title={l.reason}>
              {l.region}: degraded ({l.status === 'missing' ? 'no data' : 'no location'})
            </li>
          ))}
          {failedRegions
            .filter((r) => !degraded.some((l) => l.region === r))
            .map((r) => (
              <li key={r} data-testid={`region-status-${r}`} data-region-status="error" className="rounded bg-red-100 px-2 py-0.5 text-red-900 dark:bg-red-900/40 dark:text-red-100" title="This region's data could not be rendered">
                {r}: degraded (render error)
              </li>
            ))}
        </ul>
      )}
      {missing.length > 0 && (
        <p className="text-xs text-zinc-500">{missing.length} node(s) without a location are hidden from the map; see the topology view or table.</p>
      )}
    </div>
  );
}

/** One region's clustered markers. Throws are contained by its RegionErrorBoundary. */
function RegionMarkers({
  layer,
  zoom,
  metric,
  max,
  selectedId,
  onSelect,
  onZoomIn,
}: {
  layer: RegionLayer;
  zoom: number;
  metric: MetricLayer;
  max: number;
  selectedId: string | null;
  onSelect: (nodeId: string | null) => void;
  onZoomIn: () => void;
}) {
  const clusters: Cluster[] = clusterNodes(layer.nodes, zoom, metric);
  return (
    <g data-region={layer.region}>
      {clusters.map((c) => {
        const { x, y } = project(c.lat, c.lon, W, H);
        const value = Number.isFinite(c.value) ? c.value : 0;
        const r = 6 + (value / max) * 16 + Math.min(c.count, 20) * 0.3;
        const selected = c.nodeIds.includes(selectedId ?? '');
        const color = HEALTH_COLOR[c.health] ?? HEALTH_COLOR.degraded;
        return (
          <g
            key={c.id}
            tabIndex={0}
            role="button"
            aria-label={`${c.count} node${c.count === 1 ? '' : 's'} in ${layer.region}, worst health ${c.health}, ${METRIC_LABELS[metric]} ${value.toFixed(2)}`}
            onClick={() => (c.count === 1 ? onSelect(c.nodeIds[0]) : onZoomIn())}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (c.count === 1) onSelect(c.nodeIds[0]);
                else onZoomIn();
              }
            }}
            className="cursor-pointer focus-visible:outline"
          >
            <circle cx={x} cy={y} r={r} fill={color} opacity={0.35} stroke={color} strokeWidth={selected ? 4 : 2} />
            {c.count > 1 && (
              <text x={x} y={y + 4} textAnchor="middle" fontSize="11" fontWeight="700" fill="currentColor">{c.count}</text>
            )}
          </g>
        );
      })}
    </g>
  );
}
