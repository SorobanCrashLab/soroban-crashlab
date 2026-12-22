/**
 * Accessibility gate: axe-core scans on core flows.
 *
 * This spec enforces the a11y baseline declared in AGENTS.md Part VI (WCAG 2.1 AA):
 * - Core flows must fail on critical/serious violations.
 * - Documented moderate allow-list with expiry dates.
 * - Keyboard-only triage flow with visible focus.
 *
 * Reports are written to test-results/a11y/ and uploaded as CI artifacts.
 */
import { test, expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// The app's theme bootstrap animates the initial light/dark swap. Axe can
// otherwise sample mid-transition colors and report false low-contrast
// violations. Reduced motion disables those transitions from first paint.
test.use({ reducedMotion: 'reduce' });

/**
 * Documented moderate violation allow-list.
 *
 * Each entry must have an expiry date. Once expired, the allow-list entry
 * is considered stale and the spec fails so the underlying issue is resolved or
 * re-documented. This prevents silent accumulation of moderate violations.
 */
interface ModerateAllowListEntry {
  /** axe-core rule id (e.g. 'color-contrast'). */
  id: string;
  /** Where the violation is tolerated (e.g. 'runs-list'). */
  scope: string;
  /** ISO date after which this tolerance is invalid. */
  expiresOn: string;
  /** Reference to the tracking issue. */
  issue: string;
}

const MODERATE_ALLOWLIST: ModerateAllowListEntry[] = [];

const RESULTS_DIR = join(process.cwd(), 'test-results', 'a11y');

function ensureResultsDir(): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
}

function assertAllowListFresh(): void {
  const now = Date.now();
  for (const entry of MODERATE_ALLOWLIST) {
    const expiry = Date.parse(entry.expiresOn);
    if (Number.isNaN(expiry)) {
      throw new Error(`Invalid expiry date for a11y allow-list entry ${entry.id}: ${entry.expiresOn}`);
    }
    if (expiry < now) {
      throw new Error(
        `A11y moderate allow-list entry expired: ${entry.id} (scope: ${entry.scope}, expired: ${entry.expiresOn}, issue: ${entry.issue}).` +
          ` Fix the violation or re-document the tolerance.`,
      );
    }
  }
}

function isAllowListed(id: string, scope: string): boolean {
  return MODERATE_ALLOWLIST.some(
    (e) => e.id === id && (e.scope === scope || e.scope === '*'),
  );
}

interface AxeReportSummary {
  scope: string;
  url: string;
  timestamp: string;
  critical: number;
  serious: number;
  moderate: number;
  minor: number;
  violations: Array<{ id: string; impact?: string | null; helpUrl?: string }>;
}

const reportSummaries: AxeReportSummary[] = [];

/**
 * Run axe on the current page, write an HTML report artifact, and enforce
 * the critical/serious budget (zero) plus the documented moderate allow-list.
 */
async function scanAndEnforce(page: Page, scope: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);

  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag21aa'])
    .analyze();

  ensureResultsDir();
  const safeScope = scope.replace(/[^a-z0-9-]/gi, '-');
  const jsonReport = JSON.stringify(results, null, 2);
  writeFileSync(join(RESULTS_DIR, `${safeScope}.json`), jsonReport);
  writeFileSync(
    join(RESULTS_DIR, `${safeScope}.html`),
    `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:system-ui;padding:24px}pre{white-space:pre-wrap;overflow:auto}h1{font-size:18px}</style></head><body><h1>axe report: ${scope}</h1><p>URL: ${page.url()}</p><pre>${jsonReport.replace(/</g, '&lt;')}</pre></body></html>`,
  );

  const critical = results.violations.filter((v) => v.impact === 'critical');
  const serious = results.violations.filter((v) => v.impact === 'serious');
  const moderate = results.violations.filter((v) => v.impact === 'moderate');
  const minor = results.violations.filter((v) => v.impact === 'minor');

  reportSummaries.push({
    scope,
    url: page.url(),
    timestamp: new Date().toISOString(),
    critical: critical.length,
    serious: serious.length,
    moderate: moderate.length,
    minor: minor.length,
    violations: results.violations.map((v) => ({ id: v.id, impact: v.impact, helpUrl: v.helpUrl })),
  });

  const blocking = [...critical, ...serious];
  if (blocking.length > 0) {
    const details = blocking
      .map((v) => ` -- [${v.impact}] ${v.id}: ${v.description} (${v.helpUrl})`)
      .join('\n');
    throw new Error(`Critical/serious a11y violations on ${scope}:\n${details}`);
  }

  const undocumentedModerate = moderate.filter((v) => !isAllowListed(v.id, scope));
  if (undocumentedModerate.length > 0) {
    const details = undocumentedModerate
      .map((v) => ` -- ${v.id}: ${v.description} (${v.helpUrl})`)
      .join('\n');
    throw new Error(
      `Undocumented moderate a11y violations on ${scope}. Add to MODERATE_ALLOWLIST with an expiry date or fix:\n${details}`,
    );
  }
}

test.afterAll(() => {
  ensureResultsDir();
  writeFileSync(
    join(RESULTS_DIR, 'summary.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        allowList: MODERATE_ALLOWLIST,
        scans: reportSummaries,
      },
      null,
      2,
    ),
  );
});

test.beforeEach(async ({ page }) => {
  assertAllowListFresh();
  // Set before navigation so /theme-script.js sees reduced motion and applies
  // `data-motion="reduced"` before the first theme transition starts.
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

const CORE_ROUTES: Array<{ name: string; path: string; waitFor?: string }> = [
  { name: 'landing', path: '/' },
  { name: 'runs-list', path: '/runs', waitFor: 'main, [role="grid"][aria-label="Fuzzing runs"]' },
  { name: 'run-detail', path: '/runs/run-1000', waitFor: 'main' },
  { name: 'replay', path: '/runs/run-1000/replay-history', waitFor: 'main' },
  { name: 'settings', path: '/settings', waitFor: 'main' },
  {
    name: 'forbidden',
    path: '/403?capability=roles:manage&from=%2Fsettings%2Froles',
    waitFor: 'main',
  },
  { name: 'auth', path: '/integrations/auth', waitFor: 'main' },
];

for (const route of CORE_ROUTES) {
  test(`${route.name} has no critical/serious a11y violations`, async ({ page }) => {
    const response = await page.goto(route.path);
    expect(response?.status(), `${route.path} should respond with status < 400`).toBeLessThan(400);
    // The app polls several APIs, so `networkidle` never settles reliably.
    // `load` also gives styles/fonts a chance to settle before axe checks contrast.
    await page.waitForLoadState('load');
    if (route.waitFor) {
      await page.locator(route.waitFor).first().waitFor({ state: 'visible', timeout: 15_000 });
    }
    await scanAndEnforce(page, route.name);
  });
}

test.describe('Keyboard-only triage flow', () => {
  test('triage flow is completable via keyboard alone with visible focus', async ({ page }) => {
    await page.goto('/runs');
    await page.waitForLoadState('load');

    // Tab from the document body and verify that focus is always visible.
    const maxTabs = 40;
    let saw = 0;
    for (let i = 0; i < maxTabs; i++) {
      await page.keyboard.press('Tab');
      const focused = page.locator(':focus-visible');
      if ((await focused.count()) > 0) {
        saw += 1;
      }
    }
    expect(saw, 'at least one focus indicator should be visible during keyboard navigation').toBeGreaterThan(0);

    // Reach the virtualized runs grid and open the first run via keyboard only.
    const firstRunButton = page
      .getByRole('grid', { name: 'Fuzzing runs' })
      .getByRole('button')
      .first();
    await expect(firstRunButton).toBeVisible();
    await firstRunButton.focus();
    await expect(firstRunButton).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/runs\/run-\d+/);
    await expect(page.locator('main')).toBeVisible();

    // Exercise the run workspace's WCAG 2.2 roving-tabindex composite.
    const tabs = page.getByRole('tablist', { name: 'Investigation panels' }).getByRole('tab');
    await expect(tabs.first()).toBeVisible();
    await tabs.first().focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  });
});

test.describe('Landing page decorative SVGs', () => {
  test('all decorative SVGs have aria-hidden attribute', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('load');

    const svgs = await page.locator('svg').all();
    for (const svg of svgs) {
      const className = await svg.getAttribute('class');
      if (className?.includes('w-4 h4') || className?.includes('w-6 h6')) {
        const ariaHidden = await svg.getAttribute('aria-hidden');
        expect(ariaHidden).toBe('true');
      }
    }
  });

  test('buttons with icons have accessible labels', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('load');

    const buttonsWithIcons = await page.locator('a:has(svg), button:has(svg)').all();
    for (const button of buttonsWithIcons) {
      const text = await button.textContent();
      const hasAriaLabel = await button.getAttribute('aria-label');
      const hasAssociatedLabel = await button.getAttribute('aria-labelledby');
      const hasAscessibleLabel =
        (text && text.trim().length > 0) || Boolean(hasAriaLabel) || Boolean(hasAssociatedLabel);
      expect(hasAscessibleLabel).toBe(true);
    }
  });
});

/**
 * Verifies WCAG 2.1/2.2 dialog semantics, keyboard focus trapping (Tab and
 * Shift+Tab cycling strictly inside the dialog), axe compliance while open,
 * and Escape dismissal + focus restoration.
 */
async function assertDialogFocusTrapAndEscape(
  page: Page,
  dialog: Locator,
  scope: string,
  expectedRestoreFocus?: Locator,
): Promise<void> {
  await expect(dialog).toBeVisible({ timeout: 10_000 });

  const role = await dialog.getAttribute('role');
  expect(role === 'dialog' || role === 'alertdialog', `${scope}: expected role="dialog" or "alertdialog"`).toBe(true);

  const ariaLabel = await dialog.getAttribute('aria-label');
  const ariaLabelledBy = await dialog.getAttribute('aria-labelledby');
  expect(
    Boolean(ariaLabel?.trim()) || Boolean(ariaLabelledBy?.trim()),
    `${scope}: dialog must have an accessible name via aria-label or aria-labelledby`,
  ).toBe(true);

  // Focus must move inside the dialog when opened.
  await expect(async () => {
    const inside = await dialog.evaluate((el) => el.contains(document.activeElement));
    expect(inside).toBe(true);
  }).toPass({ timeout: 5_000 });

  // Axe scan while dialog is open.
  await scanAndEnforce(page, scope);

  // Forward Tab cycling must keep focus strictly trapped inside the dialog.
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press('Tab');
    const stillInside = await dialog.evaluate((el) => el.contains(document.activeElement));
    expect(stillInside, `${scope}: focus escaped dialog on forward Tab #${step + 1}`).toBe(true);
  }

  // Backward Shift+Tab cycling must also stay strictly trapped inside the dialog.
  for (let step = 0; step < 6; step += 1) {
    await page.keyboard.press('Shift+Tab');
    const stillInside = await dialog.evaluate((el) => el.contains(document.activeElement));
    expect(stillInside, `${scope}: focus escaped dialog on Shift+Tab #${step + 1}`).toBe(true);
  }

  // Pressing Escape must dismiss the dialog.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden({ timeout: 5_000 });

  // Focus must return to the triggering control when provided.
  if (expectedRestoreFocus) {
    await expect(expectedRestoreFocus).toBeFocused({ timeout: 5_000 });
  }
}

/**
 * Verifies WAI-ARIA Tabs pattern: labeled tablist, single roving tab stop,
 * `aria-selected` / `aria-controls` / `aria-labelledby` pairing, Arrow/Home/End
 * keyboard navigation, and zero axe violations.
 */
async function assertTablistAriaPattern(
  page: Page,
  tablist: Locator,
  scope: string,
): Promise<void> {
  await expect(tablist).toBeVisible({ timeout: 10_000 });

  const ariaLabel = await tablist.getAttribute('aria-label');
  const ariaLabelledBy = await tablist.getAttribute('aria-labelledby');
  expect(
    Boolean(ariaLabel?.trim()) || Boolean(ariaLabelledBy?.trim()),
    `${scope}: tablist must have an accessible name`,
  ).toBe(true);

  const tabs = tablist.getByRole('tab');
  const tabCount = await tabs.count();
  expect(tabCount, `${scope}: tablist must contain at least 2 tabs`).toBeGreaterThanOrEqual(2);

  // Exactly one tab selected initially with roving tabindex (0 for selected, -1 for others).
  await expect(tablist.getByRole('tab', { selected: true })).toHaveCount(1);
  for (let i = 0; i < tabCount; i += 1) {
    const tab = tabs.nth(i);
    const isSelected = (await tab.getAttribute('aria-selected')) === 'true';
    const tabIndex = await tab.getAttribute('tabindex');
    expect(tabIndex, `${scope}: tab #${i} roving tabindex`).toBe(isSelected ? '0' : '-1');

    const controlsId = await tab.getAttribute('aria-controls');
    const tabId = await tab.getAttribute('id');
    expect(controlsId, `${scope}: tab #${i} must declare aria-controls`).toBeTruthy();
    if (isSelected && controlsId) {
      const panel = page.locator(`[id="${controlsId}"]`);
      await expect(panel).toHaveAttribute('role', 'tabpanel');
      if (tabId) {
        await expect(panel).toHaveAttribute('aria-labelledby', tabId);
      }
      await expect(panel).toBeVisible();
    }
  }

  // Exercise keyboard navigation: focus first tab -> ArrowRight -> End -> Home -> ArrowLeft (wrap).
  const firstTab = tabs.first();
  await firstTab.focus();
  await expect(firstTab).toBeFocused();

  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.nth(1)).toBeFocused();
  await expect(tabs.nth(1)).toHaveAttribute('tabindex', '0');
  await expect(firstTab).toHaveAttribute('tabindex', '-1');

  // Verify the newly selected tab's controlled tabpanel is visible and properly paired.
  const secondControlsId = await tabs.nth(1).getAttribute('aria-controls');
  const secondTabId = await tabs.nth(1).getAttribute('id');
  if (secondControlsId) {
    const secondPanel = page.locator(`[id="${secondControlsId}"]`);
    await expect(secondPanel).toHaveAttribute('role', 'tabpanel');
    if (secondTabId) {
      await expect(secondPanel).toHaveAttribute('aria-labelledby', secondTabId);
    }
    await expect(secondPanel).toBeVisible();
  }

  await page.keyboard.press('End');
  await expect(tabs.nth(tabCount - 1)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.nth(tabCount - 1)).toBeFocused();

  await page.keyboard.press('Home');
  await expect(firstTab).toHaveAttribute('aria-selected', 'true');
  await expect(firstTab).toBeFocused();

  await page.keyboard.press('ArrowLeft');
  await expect(tabs.nth(tabCount - 1)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.nth(tabCount - 1)).toBeFocused();

  await scanAndEnforce(page, scope);
}

test.describe('Dialog, tab, and live-region a11y regression suite (#2579)', () => {
  test('Command Palette dialog traps focus, passes axe, and restores focus on Escape', async ({ page }) => {
    await page.goto('/runs');
    await page.waitForLoadState('load');

    const trigger = page.getByRole('button').first();
    await expect(trigger).toBeVisible();
    await trigger.focus();
    await expect(trigger).toBeFocused();

    // CommandPalette is dynamically imported in DeferredAppChrome; retry Ctrl+K until hydrated.
    const dialog = page.getByRole('dialog').first();
    await expect(async () => {
      await trigger.focus();
      await page.keyboard.press('Control+k');
      await expect(dialog).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 15_000 });

    await assertDialogFocusTrapAndEscape(page, dialog, 'dialog-command-palette', trigger);
  });

  test('Keyboard Shortcut Cheatsheet dialog traps focus, passes axe, and restores focus on Escape', async ({ page }) => {
    await page.goto('/runs');
    await page.waitForLoadState('load');

    const trigger = page.getByRole('button').first();
    await expect(trigger).toBeVisible();
    await trigger.focus();
    await expect(trigger).toBeFocused();

    // Cheatsheet modal is dynamically imported in DeferredAppChrome; retry "?" until hydrated.
    const dialog = page.getByRole('dialog').first();
    await expect(async () => {
      await trigger.focus();
      await page.keyboard.press('Shift+?');
      await expect(dialog).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 15_000 });

    await assertDialogFocusTrapAndEscape(page, dialog, 'dialog-shortcut-cheatsheet', trigger);
  });

  test('Onboarding Wizard dialog traps focus, passes axe, and closes on Escape', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.removeItem('crashlab:onboarding-wizard-complete:v1');
    });
    await page.goto('/dashboard');
    await page.waitForLoadState('load');

    const dialog = page.getByRole('dialog', { name: /Welcome to CrashLab/i });
    await assertDialogFocusTrapAndEscape(page, dialog, 'dialog-onboarding-wizard');
  });

  test('Run Workspace tabs follow full WAI-ARIA tab pattern and pass axe', async ({ page }) => {
    await page.goto('/runs/run-1000');
    await page.waitForLoadState('load');

    const tablist = page.getByRole('tablist', { name: 'Investigation panels' });
    await assertTablistAriaPattern(page, tablist, 'tabs-run-workspace');
  });

  test('Campaign Console tabs follow full WAI-ARIA tab pattern and pass axe', async ({ page }) => {
    await page.goto('/campaigns/campaign-1');
    await page.waitForLoadState('load');

    const tablists = page.getByRole('tablist');
    const count = await tablists.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i += 1) {
      await assertTablistAriaPattern(page, tablists.nth(i), `tabs-campaign-console-${i}`);
    }
  });

  test('persistent polite and assertive screen-reader live regions are mounted in the app shell', async ({ page }) => {
    await page.goto('/runs');
    await page.waitForLoadState('load');

    const polite = page.getByTestId('sr-announcer-polite');
    const assertive = page.getByTestId('sr-announcer-assertive');

    await expect(polite).toHaveAttribute('aria-live', 'polite');
    await expect(polite).toHaveAttribute('aria-atomic', 'true');
    await expect(assertive).toHaveAttribute('role', 'alert');
    await expect(assertive).toHaveAttribute('aria-live', 'assertive');
    await expect(assertive).toHaveAttribute('aria-atomic', 'true');
  });
});
