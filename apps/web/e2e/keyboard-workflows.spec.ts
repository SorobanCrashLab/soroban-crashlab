/**
 * Keyboard-only workflow suite (#2626).
 *
 * Upload, replay and triage must be completable without a pointer. Every flow
 * drives the page with `page.keyboard` only (no `.click()`), and asserts:
 *   - focus order: the target is reached in DOM order via Tab, not by script;
 *   - visible focus: the focused control has an outline or ring (box-shadow);
 *   - no traps: Tab / Shift+Tab always move focus onward and back out.
 *
 * The one pointer-free exception is the OS file chooser, which Playwright cannot
 * drive: the file input is reached and focus-checked by keyboard, then the file
 * is attached with `setInputFiles` (the equivalent of confirming the dialog).
 */
import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

interface FocusInfo {
  tag: string;
  label: string;
  visibleRing: boolean;
  key: string;
}

async function focusInfo(page: Page): Promise<FocusInfo> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return { tag: 'BODY', label: '', visibleRing: false, key: 'body' };
    const s = getComputedStyle(el);
    const outline = parseFloat(s.outlineWidth || '0') > 0 && s.outlineStyle !== 'none';
    const ring = !!s.boxShadow && s.boxShadow !== 'none';
    const label =
      el.getAttribute('aria-label') ?? (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const path = `${el.tagName}|${el.getAttribute('data-card-id') ?? ''}|${label}|${el.getAttribute('href') ?? ''}`;
    return { tag: el.tagName, label, visibleRing: outline || ring, key: path };
  });
}

/** Tab (or Shift+Tab) until `match` holds; returns every stop visited, in order. */
async function tabTo(
  page: Page,
  match: (f: FocusInfo) => boolean,
  { max = 80, reverse = false }: { max?: number; reverse?: boolean } = {},
): Promise<FocusInfo[]> {
  const visited: FocusInfo[] = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(reverse ? 'Shift+Tab' : 'Tab');
    const info = await focusInfo(page);
    visited.push(info);
    if (match(info)) return visited;
  }
  throw new Error(
    `keyboard focus never reached the target in ${max} Tab presses; visited: ${visited
      .map((v) => `${v.tag}:${v.label}`)
      .slice(0, 12)
      .join(' > ')}`,
  );
}

/** No-trap check: focus keeps moving forward through distinct stops, then back. */
async function expectNoKeyboardTrap(page: Page, stops = 12) {
  const forward: string[] = [];
  for (let i = 0; i < stops; i++) {
    await page.keyboard.press('Tab');
    forward.push((await focusInfo(page)).key);
  }
  expect(new Set(forward).size, 'Tab must reach several distinct stops').toBeGreaterThan(3);
  for (let i = 1; i < forward.length; i++) {
    expect(forward[i], `Tab stuck on the same control at press ${i + 1}`).not.toBe(forward[i - 1]);
  }
  await page.keyboard.press('Shift+Tab');
  expect((await focusInfo(page)).key, 'Shift+Tab must step back to the previous stop').toBe(
    forward[forward.length - 2],
  );
}

/** Focus order must be a real tab sequence: each visited element is focusable and ringed. */
function expectInteractiveStopsShowFocus(stops: FocusInfo[]) {
  const unringed = stops.filter((s) => s.tag !== 'BODY' && !s.visibleRing);
  expect(
    unringed.map((s) => `${s.tag}:${s.label}`),
    'every focus stop must show a visible focus indicator',
  ).toEqual([]);
}

test.describe('keyboard-only workflows', () => {
  test('upload: reach the file input, see focus, attach, get a result', async ({ page }) => {
    await page.goto('/wasm-ingestion');
    await expect(page.getByRole('heading', { name: /WASM Contract Ingestion/i })).toBeVisible();

    // Focus order: skip-link/nav first, then the file input in DOM order.
    const stops = await tabTo(page, (f) => f.tag === 'INPUT');
    expectInteractiveStopsShowFocus(stops);
    const input = page.locator('input[type="file"]');
    await expect(input).toBeFocused();
    expect((await focusInfo(page)).visibleRing, 'file input shows a focus ring').toBe(true);

    // Minimal valid wasm module (magic + version): enough to be parsed.
    await input.setInputFiles({
      name: 'empty.wasm',
      mimeType: 'application/wasm',
      buffer: Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    });
    await expect(page.getByText('Exported Functions').first()).toBeVisible({ timeout: 15_000 });

    // Focus survives the state change and can still move on (no trap).
    await expectNoKeyboardTrap(page, 6);
  });

  test('replay: trigger a replay from the runs table with Enter', async ({ page }) => {
    await page.goto('/runs');
    const replay = page.getByRole('button', { name: /^Replay fuzzing run /i }).first();
    await expect(replay).toBeVisible({ timeout: 30_000 });

    const stops = await tabTo(page, (f) => /^Replay fuzzing run /.test(f.label), { max: 150 });
    expectInteractiveStopsShowFocus(stops);
    await expect(replay).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(page.getByText(/^Queued: /).first()).toBeVisible({ timeout: 30_000 });

    // The trigger stays reachable and focus is not lost to <body>.
    await expect(page.locator(':focus')).not.toHaveCount(0);
    expect((await focusInfo(page)).tag).not.toBe('BODY');

    // Space activates the same control (WAI-ARIA button contract).
    await page.keyboard.press('Space');
    await expectNoKeyboardTrap(page, 8);
  });

  test('replay: result page is keyboard navigable', async ({ page, request }) => {
    const res = await request.post('/api/runs/run-1024/replay', { data: { runner: 'mock' } });
    test.skip(!res.ok(), 'run-1024 has no replayable crash in this build');
    const { jobId } = await res.json();
    await page.goto(`/replay/${jobId}`);
    await expect(page.locator('main, [role="main"]').first()).toBeVisible();

    const stops: FocusInfo[] = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      stops.push(await focusInfo(page));
    }
    expectInteractiveStopsShowFocus(stops);
    await page.keyboard.press('Shift+Tab');
    expect((await focusInfo(page)).key).toBe(stops[stops.length - 2].key);
  });

  test('triage: lift, move and cancel a card with the keyboard alone', async ({ page }) => {
    await page.goto('/triage');
    const cards = page.locator('[data-card-id]');
    await expect(cards.first()).toBeVisible({ timeout: 30_000 });
    test.skip((await cards.count()) < 2, 'need two cards to exercise movement');

    // Roving tabindex: the board is ONE tab stop.
    await tabTo(page, (f) => f.key.includes('|run-') || /^Run /.test(f.label));
    const firstId = await page.evaluate(() => document.activeElement?.getAttribute('data-card-id'));
    expect(firstId).toBeTruthy();
    expect((await focusInfo(page)).visibleRing, 'focused card shows a focus ring').toBe(true);

    // Arrow keys move focus between cards without Tab.
    await page.keyboard.press('ArrowDown');
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-card-id')))
      .not.toBe(firstId);
    expect((await focusInfo(page)).visibleRing).toBe(true);

    // Space lifts (announced), Escape cancels (announced), focus stays on a card.
    await page.keyboard.press('Space');
    await expect(page.locator('[aria-label$=", lifted"]')).toHaveCount(1);
    await expect(page.getByRole('status').filter({ hasText: /^Lifted / })).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('[aria-label$=", lifted"]')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: /Cancelled move/ })).toHaveCount(1);
    expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-card-id'))).toBe(true);

    // No trap: Tab leaves the board entirely, Shift+Tab comes back.
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-card-id'))).toBe(false);
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-card-id'))).toBe(true);
  });

  test('triage: filter chips are reachable, ringed and operable', async ({ page }) => {
    await page.goto('/triage');
    await expect(page.getByRole('group', { name: /Filter triage columns/i })).toBeVisible({ timeout: 30_000 });

    const group = page.getByRole('group', { name: /Filter triage columns/i });
    const stops = await tabTo(page, (f) => f.tag === 'BUTTON' && /^All$/.test(f.label));
    expectInteractiveStopsShowFocus(stops);
    await expect(group.getByRole('button', { name: 'All' })).toBeFocused();

    // Arrow keys move along the chips; Enter selects the focused one.
    await page.keyboard.press('ArrowRight');
    const second = group.getByRole('button').nth(1);
    await expect(second).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(second).toHaveAttribute('aria-pressed', 'true');
    await expect(group.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'false');
  });
});
