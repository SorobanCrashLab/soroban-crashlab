/**
 * Null-safe layer adapters for the geo-topology explorer (#2478).
 *
 * The topology API can return partial data: a frame may be `null`, a region
 * may have no nodes in the current frame, or every node in a region may lack
 * coordinates. None of that may blank the whole map, so these helpers never
 * throw. They coerce what they can and describe what is missing so each
 * region can render a labelled degraded state instead.
 */

import { normalizeFrame, type TopoNode, type TopologyFrame } from '@/lib/topology/normalize';

export type RegionStatus = 'ok' | 'missing' | 'unlocated';

export interface RegionLayer {
  region: string;
  status: RegionStatus;
  /** Nodes of this region in the current frame (empty when `missing`). */
  nodes: TopoNode[];
  /** Human-readable reason shown next to a degraded region. */
  reason?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Normalizes an untrusted `frames` payload. Non-array payloads yield `[]`,
 * and frames that are not objects or that fail to normalize are dropped, so
 * one bad frame never takes the others down with it.
 */
export function safeFrames(raw: unknown): TopologyFrame[] {
  if (!Array.isArray(raw)) return [];
  const frames: TopologyFrame[] = [];
  for (const f of raw) {
    if (!isRecord(f)) continue;
    try {
      frames.push(normalizeFrame(f));
    } catch {
      // A frame that cannot be normalized is skipped, not fatal.
    }
  }
  return frames;
}

/** Every region seen in any frame, sorted, so a region that drops out of one frame stays listed. */
export function knownRegions(frames: TopologyFrame[]): string[] {
  const regions = new Set<string>();
  for (const f of frames) for (const n of f?.nodes ?? []) if (n?.region) regions.add(n.region);
  return Array.from(regions).sort();
}

/**
 * Splits a frame into one layer per region. A region known from other frames
 * but absent from this one is `missing`; a region whose nodes all lack
 * coordinates is `unlocated` (shown in the topology view and table, not on the
 * map). Never throws, including for an undefined frame.
 */
export function buildRegionLayers(frame: TopologyFrame | null | undefined, regions: string[] = []): RegionLayer[] {
  const byRegion = new Map<string, TopoNode[]>();
  for (const r of regions) byRegion.set(r, []);
  for (const n of frame?.nodes ?? []) {
    if (!n) continue;
    const region = n.region || 'unknown';
    const list = byRegion.get(region);
    if (list) list.push(n);
    else byRegion.set(region, [n]);
  }

  return Array.from(byRegion.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([region, nodes]): RegionLayer => {
      if (nodes.length === 0) {
        return { region, status: 'missing', nodes, reason: 'No topology data for this time window' };
      }
      if (nodes.every((n) => n.lat === null || n.lon === null)) {
        return { region, status: 'unlocated', nodes, reason: 'No location data; shown in the topology view and table' };
      }
      return { region, status: 'ok', nodes };
    });
}

/** Regions that cannot be drawn normally on the map. */
export function degradedRegions(layers: RegionLayer[]): RegionLayer[] {
  return layers.filter((l) => l.status !== 'ok');
}
