// @vitest-environment jsdom
/**
 * #2478: map layers must handle missing region data safely.
 *
 * Component tests with partial data: one missing or broken region must not
 * blank the map, degraded regions are labelled, and errors do not propagate.
 */
import React from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeFrame, type TopologyFrame } from '@/lib/topology/normalize';
import * as clustering from '@/lib/topology/clustering';
import { buildRegionLayers, degradedRegions, knownRegions, safeFrames } from './layers/regionLayers';
import GeoMapView from './map/GeoMapView';
import TimelinePlayback from './TimelinePlayback';
import GeoTopologyExplorer from './GeoTopologyExplorer';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

function node(id: string, region: string, lat: number | null = 10, lon: number | null = 10) {
  return { id, label: id, kind: 'runner', region, network: 'testnet', health: 'healthy', lat, lon, metrics: { crashRate: 0.1 } };
}

function frame(nodes: Array<Record<string, unknown>>, t = 1_700_000_000_000): TopologyFrame {
  return normalizeFrame({ t, nodes, edges: [] });
}

const fullFrame = () =>
  frame([node('a1', 'us-east', 40, -74), node('a2', 'us-east', 41, -73), node('b1', 'eu-west', 53, -6), node('c1', 'ap-south', 19, 72)]);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('null-safe region layer adapters', () => {
  it('safeFrames drops non-object and malformed frames instead of throwing', () => {
    expect(safeFrames(undefined)).toEqual([]);
    expect(safeFrames({ frames: 'nope' })).toEqual([]);
    const frames = safeFrames([null, 42, 'x', [], { t: 1, nodes: [node('a', 'us-east')] }, { nodes: null }]);
    expect(frames).toHaveLength(2);
    expect(frames[0].nodes.map((n) => n.id)).toEqual(['a']);
    expect(frames[1].nodes).toEqual([]);
  });

  it('marks a region known from other frames but absent from this one as missing', () => {
    const regions = knownRegions([fullFrame()]);
    const partial = frame([node('a1', 'us-east'), node('c1', 'ap-south')]);
    const layers = buildRegionLayers(partial, regions);
    expect(layers.map((l) => [l.region, l.status])).toEqual([
      ['ap-south', 'ok'],
      ['eu-west', 'missing'],
      ['us-east', 'ok'],
    ]);
    expect(degradedRegions(layers).map((l) => l.region)).toEqual(['eu-west']);
  });

  it('marks a region whose nodes all lack coordinates as unlocated', () => {
    const layers = buildRegionLayers(frame([node('a1', 'us-east'), node('x1', 'dark', null, null)]));
    expect(layers.find((l) => l.region === 'dark')?.status).toBe('unlocated');
  });

  it('never throws on an undefined frame', () => {
    expect(buildRegionLayers(undefined, ['us-east'])).toEqual([
      { region: 'us-east', status: 'missing', nodes: [], reason: 'No topology data for this time window' },
    ]);
  });
});

describe('GeoMapView with partial data', () => {
  it('renders the other regions and labels the missing one as degraded', () => {
    const partial = frame([node('a1', 'us-east', 40, -74), node('c1', 'ap-south', 19, 72)]);
    render(<GeoMapView frame={partial} layer="crashRate" selectedId={null} onSelect={() => {}} regions={['ap-south', 'eu-west', 'us-east']} />);

    const map = screen.getByRole('group', { name: 'Geographic map of nodes' });
    expect(within(map).getByRole('button', { name: /in us-east/ })).toBeTruthy();
    expect(within(map).getByRole('button', { name: /in ap-south/ })).toBeTruthy();

    const status = screen.getByTestId('region-status-eu-west');
    expect(status.textContent).toContain('eu-west: degraded (no data)');
    expect(status.getAttribute('data-region-status')).toBe('missing');
  });

  it('contains a region whose layer throws: the map stays up and the region is labelled', () => {
    const real = clustering.clusterNodes;
    vi.spyOn(clustering, 'clusterNodes').mockImplementation((nodes, zoom, layer) => {
      if (nodes.some((n) => n.region === 'eu-west')) throw new Error('bad topology for eu-west');
      return real(nodes, zoom, layer);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() =>
      render(<GeoMapView frame={fullFrame()} layer="crashRate" selectedId={null} onSelect={() => {}} />),
    ).not.toThrow();

    const map = screen.getByRole('group', { name: 'Geographic map of nodes' });
    expect(within(map).getByRole('button', { name: /in us-east/ })).toBeTruthy();
    expect(within(map).getByRole('button', { name: /in ap-south/ })).toBeTruthy();
    expect(within(map).queryByRole('button', { name: /in eu-west/ })).toBeNull();
    expect(screen.getByTestId('region-degraded-eu-west').getAttribute('aria-label')).toBe('eu-west: degraded, data unavailable');
    expect(screen.getByTestId('region-status-eu-west').textContent).toContain('render error');
    consoleError.mockRestore();
  });

  it('labels a region with no coordinates instead of dropping it silently', () => {
    const f = frame([node('a1', 'us-east', 40, -74), node('x1', 'dark', null, null)]);
    render(<GeoMapView frame={f} layer="crashRate" selectedId={null} onSelect={() => {}} />);
    expect(screen.getByTestId('region-status-dark').textContent).toContain('dark: degraded (no location)');
  });
});

describe('TimelinePlayback with partial data', () => {
  it('does not throw on a missing or invalid timestamp', () => {
    expect(() =>
      render(<TimelinePlayback timestamps={[1_700_000_000_000, Number.NaN]} index={1} onIndex={() => {}} />),
    ).not.toThrow();
    expect(screen.getByText('Unknown time')).toBeTruthy();
  });

  it('clamps an out-of-range index', () => {
    expect(() => render(<TimelinePlayback timestamps={[1_700_000_000_000]} index={5} onIndex={() => {}} />)).not.toThrow();
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0');
  });
});

describe('GeoTopologyExplorer with a partial API payload', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('renders the map with degraded labels instead of an error when frames are partial', async () => {
    const payload = {
      privacy: 'strict',
      frames: [
        null,
        { t: 1_700_000_000_000, nodes: [node('a1', 'us-east', 40, -74), node('b1', 'eu-west', 53, -6)], edges: [] },
        // The latest frame has no data at all for eu-west.
        { t: 1_700_000_060_000, nodes: [node('a1', 'us-east', 40, -74)], edges: [] },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => payload })),
    );

    await act(async () => {
      render(<GeoTopologyExplorer />);
    });

    expect(screen.queryByRole('alert')).toBeNull();
    const map = await screen.findByRole('group', { name: 'Geographic map of nodes' });
    expect(within(map).getByRole('button', { name: /in us-east/ })).toBeTruthy();
    expect(screen.getByTestId('region-status-eu-west').textContent).toContain('eu-west: degraded (no data)');
    vi.unstubAllGlobals();
  });

  it('treats a payload without frames as empty data rather than crashing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ privacy: 'strict' }) })),
    );
    await act(async () => {
      render(<GeoTopologyExplorer />);
    });
    expect(screen.getByRole('alert').textContent).toBe('No topology data');
    vi.unstubAllGlobals();
  });
});
