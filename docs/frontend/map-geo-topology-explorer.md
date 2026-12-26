# Map and topology explorer

`/analytics/topology` (#2303) shows where failures, latency and queue pressure concentrate, geographically and by service dependency.

## Views

- **Geo map** (`features/geo-topology/map/GeoMapView.tsx`): an offline-safe equirectangular SVG (no tile server). Nodes are grid-clustered by zoom (`lib/topology/clustering.ts`); marker size is the selected data layer and the ring colour is the worst health in the cluster. Nodes with no usable coordinates are listed in the table/topology view instead.
- **Topology** (`topology/TopologyGraphView.tsx`): a deterministic layered graph (`lib/topology/layout.ts`: callers left, dependencies right, ordered by id), so the same data always draws the same picture. Selecting a node highlights downstream failure propagation along edges with a failure rate of 5% or more.
- **Table view** is a keyboard-accessible alternative to both.

## Layers, filters, time

Layers: run volume, crash rate, latency, budget exhaustion, queue depth. Filter by type, health and region. `TimelinePlayback` scrubs or plays through the frames returned by `/api/topology`.

## Share and export

State (layer, view, filters, frame, selected node) is in the URL query. Export **topology JSON** or **GeoJSON** (`[lon, lat]` order) for the filtered frame.

## Privacy

Infrastructure locations are sensitive. `/api/topology` returns **strict** data by default: coordinates rounded to whole degrees and node labels masked. Full detail requires the `x-crashlab-role: maintainer` header and `privacy=standard`. The role header is a stand-in until real authentication is wired up; do not rely on it for production access control.

## Partial and missing data

One bad region must never blank the map (#2478):

- `safeFrames` (in `features/geo-topology/layers/regionLayers.ts`) drops frames that are `null`, not objects, or fail to normalize, and treats a payload without `frames` as empty instead of throwing.
- `buildRegionLayers` splits the current frame into one layer per region. A region seen in other frames but absent from this one is **missing**; a region whose nodes all lack coordinates is **unlocated**. Both are listed under the map as `<region>: degraded (...)`. With a kind, health or network filter active, only regions present in the frame are considered, so a filter never makes a region look missing.
- Each region is clustered and drawn inside its own `RegionErrorBoundary`. If a region's layer throws, only that region is replaced by a labelled degraded marker (`<region>: degraded (render error)`); other regions, the controls, the timeline and the table keep working, and the error does not propagate. The whole map/topology view is also wrapped, as a last line of defence.
- `TimelinePlayback` tolerates missing or invalid timestamps and out-of-range indexes (shows "Unknown time" instead of throwing).

Component tests with partial data: `src/features/geo-topology/geo-topology-partial-data.test.tsx` (`npx vitest run src/features/geo-topology`).

## Data

`/api/topology` currently generates deterministic sample frames (including an emerging incident). Replace `buildFrames` with the telemetry service; the rest consumes `normalizeFrame` output.

Tests: `npm run test:features` (from `apps/web`). Clustering 12,000 nodes runs well under 500 ms.
