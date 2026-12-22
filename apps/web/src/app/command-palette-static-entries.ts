/**
 * Feature-owned static command palette entries: navigation + actions.
 *
 * The entries themselves are generated from `command-registry.source.json`
 * (see `scripts/generate-command-registry.mjs`). This module only binds each
 * generated command to its behaviour; a generated action with no handler is
 * an error, so the palette cannot drift from its sources silently.
 */
import type { CommandEntry } from '../lib/command-palette/registry';
import { clearRecents } from '../lib/command-palette/recents';
import {
  PALETTE_ACTION_COMMANDS,
  PALETTE_ROUTE_COMMANDS,
  type PaletteActionId,
} from '../lib/command-palette/generated-commands';

export interface StaticEntryDeps {
  navigate: (path: string) => void;
  toggleTheme: () => void;
  toggleMaintainerMode: () => void;
  exportCurrentView: () => void;
  onRecentsCleared: () => void;
}

/** One handler per action id; the type rejects both missing and unknown ids. */
const ACTION_HANDLERS: Record<PaletteActionId, (deps: StaticEntryDeps) => void> = {
  'action:toggle-theme': (deps) => deps.toggleTheme(),
  'action:toggle-maintainer-mode': (deps) => deps.toggleMaintainerMode(),
  'action:export-current-view': (deps) => deps.exportCurrentView(),
  'action:clear-recent-commands': (deps) => {
    clearRecents();
    deps.onRecentsCleared();
  },
};

export function buildStaticEntries(deps: StaticEntryDeps): CommandEntry[] {
  const navigation: CommandEntry[] = PALETTE_ROUTE_COMMANDS.map((command) => ({
    id: command.id,
    title: command.title,
    category: 'navigation',
    route: command.route,
    ...(command.keywords ? { keywords: [...command.keywords] } : {}),
    run: () => deps.navigate(command.route),
  }));

  const actions: CommandEntry[] = PALETTE_ACTION_COMMANDS.map((command) => {
    const handler = ACTION_HANDLERS[command.id];
    if (!handler) {
      throw new Error(`No palette handler registered for generated action "${command.id}"`);
    }
    return {
      id: command.id,
      title: command.title,
      category: 'action',
      ...(command.keywords ? { keywords: [...command.keywords] } : {}),
      run: () => handler(deps),
    };
  });

  return [...navigation, ...actions];
}
