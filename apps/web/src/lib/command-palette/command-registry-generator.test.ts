import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import {
  OUTPUT_PATH,
  SOURCE_PATH,
  pageFileExists,
  renderGeneratedCommands,
  validateSources,
} from '../../../scripts/generate-command-registry.mjs';

const validSources = {
  routes: [{ id: 'nav:runs', title: 'Go to Runs', route: '/runs' }],
  actions: [{ id: 'action:toggle-theme', title: 'Toggle light / dark theme' }],
};

const allRoutesExist = () => true;

describe('command registry generator', () => {
  it('accepts well-formed sources whose routes all exist', () => {
    expect(() => validateSources(validSources, allRoutesExist)).not.toThrow();
  });

  it('rejects a stale command whose route has no page', () => {
    const routeExists = (route: string) => route !== '/runs';
    expect(() => validateSources(validSources, routeExists)).toThrow(/stale command, route "\/runs"/);
  });

  it('rejects duplicate ids across routes and actions', () => {
    const sources = {
      routes: [{ id: 'dup', title: 'Go to Runs', route: '/runs' }],
      actions: [{ id: 'dup', title: 'Something else' }],
    };
    expect(() => validateSources(sources, allRoutesExist)).toThrow(/duplicate id "dup"/);
  });

  it('rejects two commands that navigate to the same route', () => {
    const sources = {
      routes: [
        { id: 'nav:runs', title: 'Go to Runs', route: '/runs' },
        { id: 'nav:runs-again', title: 'Open Runs', route: '/runs' },
      ],
      actions: [],
    };
    expect(() => validateSources(sources, allRoutesExist)).toThrow(/duplicate route "\/runs"/);
  });

  it('rejects duplicate titles, ignoring case and surrounding whitespace', () => {
    const sources = {
      routes: [],
      actions: [
        { id: 'action:a', title: 'Toggle Theme' },
        { id: 'action:b', title: '  toggle theme ' },
      ],
    };
    expect(() => validateSources(sources, allRoutesExist)).toThrow(/duplicate title "toggle theme"/);
  });

  it('reports every problem in one error', () => {
    const sources = {
      routes: [{ id: 'nav:gone', title: 'Go to Gone', route: '/definitely-not-a-page' }],
      actions: [{ id: 'nav:gone', title: 'Go to Gone' }],
    };
    expect(() => validateSources(sources)).toThrow(/stale command[\s\S]*duplicate id "nav:gone"[\s\S]*duplicate title/);
  });

  it('renders deterministic output for the same sources', () => {
    expect(renderGeneratedCommands(validSources)).toBe(renderGeneratedCommands(validSources));
  });

  it('keeps the committed generated-commands.ts in sync with its source (drift check)', () => {
    const sources = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
    expect(fs.readFileSync(OUTPUT_PATH, 'utf8')).toBe(renderGeneratedCommands(sources));
  });

  it('points every committed route at a real page today', () => {
    const sources = JSON.parse(fs.readFileSync(SOURCE_PATH, 'utf8'));
    for (const entry of sources.routes) {
      expect(pageFileExists(entry.route), `${entry.route} has no page`).toBe(true);
    }
  });
});
