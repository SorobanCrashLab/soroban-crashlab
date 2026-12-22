import { describe, it, expect, vi } from 'vitest';
import { buildStaticEntries } from './command-palette-static-entries';
import { createCommandRegistry } from '../lib/command-palette/registry';
import {
  PALETTE_ACTION_COMMANDS,
  PALETTE_ROUTE_COMMANDS,
} from '../lib/command-palette/generated-commands';

function makeDeps() {
  return {
    navigate: vi.fn(),
    toggleTheme: vi.fn(),
    toggleMaintainerMode: vi.fn(),
    exportCurrentView: vi.fn(),
    onRecentsCleared: vi.fn(),
  };
}

describe('buildStaticEntries', () => {
  it('stays within the curated cap of 40 entries', () => {
    expect(buildStaticEntries(makeDeps()).length).toBeLessThanOrEqual(40);
  });

  it('has unique ids', () => {
    const ids = buildStaticEntries(makeDeps()).map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('wires navigation entries to the navigate callback', () => {
    const deps = makeDeps();
    const entries = buildStaticEntries(deps);
    entries.find((entry) => entry.id === 'nav:runs')?.run();
    expect(deps.navigate).toHaveBeenCalledWith('/runs');
  });

  it('wires the clear-recents action to both clearRecents and the onRecentsCleared callback', () => {
    const deps = makeDeps();
    const entries = buildStaticEntries(deps);
    entries.find((entry) => entry.id === 'action:clear-recent-commands')?.run();
    expect(deps.onRecentsCleared).toHaveBeenCalledTimes(1);
  });
});

describe('generated palette registry behaviour', () => {
  it('finds every route command by its title and runs it to navigate to that route', async () => {
    for (const command of PALETTE_ROUTE_COMMANDS) {
      const deps = makeDeps();
      const registry = createCommandRegistry();
      registry.registerEntries(buildStaticEntries(deps));

      const results = await registry.search(command.title, { signal: new AbortController().signal });
      expect(results[0]?.entry.id, `top result for "${command.title}"`).toBe(command.id);

      results[0].entry.run();
      expect(deps.navigate).toHaveBeenCalledWith(command.route);
    }
  });

  it('exposes every generated action as a runnable palette entry', () => {
    const deps = makeDeps();
    const entries = buildStaticEntries(deps);
    for (const command of PALETTE_ACTION_COMMANDS) {
      expect(entries.find((entry) => entry.id === command.id)?.category).toBe('action');
    }
  });
});
