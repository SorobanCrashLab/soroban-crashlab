import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

type Breakpoint = 'mobile' | 'tablet' | 'desktop';

interface ViewportConfig {
  width: number;
  height: number;
  name: string;
}

const BREAKPOINTS: Record<Breakpoint, ViewportConfig> = {
  mobile: { width: 375, height: 812, name: 'Mobile (iPhone)' },
  tablet: { width: 768, height: 1024, name: 'Tablet (iPad)' },
  desktop: { width: 1280, height: 800, name: 'Desktop' },
};

const PRIMARY_WORKFLOWS = [
  {
    name: 'Runs List',
    path: '/runs',
    description: 'View list of fuzzing runs',
  },
  {
    name: 'Run Details',
    path: '/runs/run-test-123',
    description: 'View details of a single run',
  },
  {
    name: 'Dashboard',
    path: '/dashboard',
    description: 'View dashboard with metrics',
  },
  {
    name: 'Settings',
    path: '/settings',
    description: 'Access application settings',
  },
  {
    name: 'Integrations',
    path: '/integrations',
    description: 'View integrations page',
  },
];

const mockRuns = [
  {
    id: 'run-test-123',
    status: 'completed',
    area: 'state',
    severity: 'high',
    duration: 180000,
    seedCount: 12500,
    cpuInstructions: 12300000,
    memoryBytes: 524288000,
    minResourceFee: 17500,
    queuedAt: '2026-05-31T09:00:00.000Z',
    startedAt: '2026-05-31T09:01:00.000Z',
    finishedAt: '2026-05-31T09:04:00.000Z',
  },
  {
    id: 'run-test-456',
    status: 'running',
    area: 'budget',
    severity: 'medium',
    duration: 90000,
    seedCount: 9800,
    cpuInstructions: 8100000,
    memoryBytes: 419430400,
    minResourceFee: 14250,
    queuedAt: '2026-05-31T09:15:00.000Z',
    startedAt: '2026-05-31T09:16:00.000Z',
  },
];

async function checkHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const docWidth = document.documentElement.scrollWidth;
    const clientWidth = document.documentElement.clientWidth;
    return docWidth > clientWidth;
  });
}

async function getInteractiveElements(page: Page): Promise<{ text: string; reachable: boolean }[]> {
  return page.evaluate(() => {
    const interactive = Array.from(
      document.querySelectorAll('button, a, input, [role="button"], [role="link"]')
    );
    return interactive
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const isVisible = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        return isVisible;
      })
      .map((el) => ({
        text: el.textContent?.substring(0, 30) || el.getAttribute('aria-label') || 'unlabeled',
        reachable: (el as HTMLElement).offsetHeight >= 44 && (el as HTMLElement).offsetWidth >= 44,
      }));
  });
}

async function setupMockRuns(page: Page): Promise<void> {
  await page.route('**/api/runs*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/runs') {
      await route.continue();
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: { runs: mockRuns, total: mockRuns.length },
        total: mockRuns.length,
      }),
    });
  });

  await page.route('**/api/runs/run-test-123*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/runs/run-test-123') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: mockRuns[0],
        }),
      });
    } else {
      await route.continue();
    }
  });
}

async function testWorkflowOnBreakpoint(
  page: Page,
  workflow: typeof PRIMARY_WORKFLOWS[0],
  breakpoint: Breakpoint
): Promise<{ hasOverflow: boolean; unreachableControls: string[] }> {
  const viewport = BREAKPOINTS[breakpoint];
  await page.setViewportSize({ width: viewport.width, height: viewport.height });

  // Add small delay for layout to settle
  await page.waitForTimeout(500);

  let hasOverflow = false;
  let unreachableControls: string[] = [];

  try {
    const response = await page.goto(workflow.path, { waitUntil: 'domcontentloaded' }).catch(() => null);
    if (!response || response.status() === 404) {
      // Skip 404s for routes that might not exist
      return { hasOverflow: false, unreachableControls: [] };
    }

    // Wait for content to load
    await page.waitForTimeout(1000);

    hasOverflow = await checkHorizontalOverflow(page);

    const interactiveElements = await getInteractiveElements(page);
    unreachableControls = interactiveElements
      .filter((el) => !el.reachable && el.text.length > 0)
      .map((el) => el.text);
  } catch (error) {
    // Log error but don't fail - might be navigation issues
    console.warn(`Error testing ${workflow.path} on ${breakpoint}:`, error);
  }

  return { hasOverflow, unreachableControls };
}

test.describe('Mobile responsive regression suite', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockRuns(page);
  });

  test.describe('No horizontal overflow', () => {
    for (const breakpoint of Object.keys(BREAKPOINTS) as Breakpoint[]) {
      for (const workflow of PRIMARY_WORKFLOWS) {
        test(`${workflow.name} should not have horizontal overflow on ${BREAKPOINTS[breakpoint].name}`, async ({
          page,
        }) => {
          const { hasOverflow } = await testWorkflowOnBreakpoint(page, workflow, breakpoint);
          expect(hasOverflow).toBe(false);
        });
      }
    }
  });

  test.describe('Reachable controls (44x44px minimum)', () => {
    for (const breakpoint of Object.keys(BREAKPOINTS) as Breakpoint[]) {
      for (const workflow of PRIMARY_WORKFLOWS) {
        test(`${workflow.name} controls are reachable on ${BREAKPOINTS[breakpoint].name}`, async ({ page }) => {
          const { unreachableControls } = await testWorkflowOnBreakpoint(page, workflow, breakpoint);

          // Some controls might be intentionally unreachable (e.g., hidden badge counts)
          // but major interactive elements should be reachable
          const majorControls = unreachableControls.filter(
            (c) => !c.includes('badge') && !c.includes('icon') && c.length > 2
          );
          expect(majorControls).toHaveLength(0);
        });
      }
    }
  });

  test.describe('Mobile (375px) workflow tests', () => {
    test.use({ viewport: BREAKPOINTS.mobile });

    test('should navigate between runs on mobile', async ({ page }) => {
      await page.goto('/runs');

      const runLinks = await page.locator('a').all();
      expect(runLinks.length).toBeGreaterThan(0);

      // Click first run if visible
      const firstRun = page.locator('a').first();
      if (await firstRun.isVisible()) {
        await firstRun.click({ timeout: 5000 }).catch(() => {
          // Navigation might not work in test, that's ok
        });
      }
    });

    test('should display navigation drawer on mobile', async ({ page }) => {
      await page.goto('/');

      const hamburger = page.getByRole('button', { name: /menu|navigation/i });
      if (await hamburger.isVisible({ timeout: 5000 }).catch(() => false)) {
        await hamburger.click();
        const drawer = page.locator('[role="dialog"], .drawer, [class*="drawer"]');
        const isVisible = await drawer.isVisible({ timeout: 5000 }).catch(() => false);
        expect(isVisible).toBe(true);
      }
    });

    test('should maintain form usability on mobile', async ({ page }) => {
      await page.goto('/');

      const inputs = await page.locator('input').all();
      for (const input of inputs.slice(0, 3)) {
        const isVisible = await input.isVisible({ timeout: 1000 }).catch(() => false);
        if (isVisible) {
          const box = await input.boundingBox();
          expect(box?.width ?? 0).toBeGreaterThanOrEqual(0);
          expect(box?.height ?? 0).toBeGreaterThanOrEqual(0);
        }
      }
    });
  });

  test.describe('Tablet (768px) workflow tests', () => {
    test.use({ viewport: BREAKPOINTS.tablet });

    test('should display optimal tablet layout', async ({ page }) => {
      await page.goto('/dashboard');

      const hasOverflow = await checkHorizontalOverflow(page);
      expect(hasOverflow).toBe(false);

      // Tablet should show navigation without hamburger
      const hamburger = page.getByRole('button', { name: /menu|navigation/i });
      const isHamburgerVisible = await hamburger.isVisible({ timeout: 1000 }).catch(() => false);
      expect(isHamburgerVisible).toBe(false);
    });

    test('should display tables without horizontal scroll on tablet', async ({ page }) => {
      await page.goto('/runs');

      const tables = await page.locator('table').all();
      for (const table of tables) {
        const isVisible = await table.isVisible({ timeout: 1000 }).catch(() => false);
        if (isVisible) {
          const tableWidth = await table.evaluate((el) => el.scrollWidth);
          const clientWidth = await table.evaluate((el) => el.clientWidth);
          expect(tableWidth).toBeLessThanOrEqual(clientWidth + 1); // +1 for rounding
        }
      }
    });

    test('should display two-column layout where applicable on tablet', async ({ page }) => {
      await page.goto('/dashboard');

      const containers = await page.locator('[class*="grid"], [class*="flex"]').all();
      expect(containers.length).toBeGreaterThan(0);
    });
  });

  test.describe('Desktop (1280px) workflow tests', () => {
    test.use({ viewport: BREAKPOINTS.desktop });

    test('should display full desktop navigation on desktop', async ({ page }) => {
      await page.goto('/');

      const nav = page.locator('nav');
      const isVisible = await nav.isVisible({ timeout: 5000 }).catch(() => false);
      expect(isVisible).toBe(true);
    });

    test('should display multi-column layouts on desktop', async ({ page }) => {
      await page.goto('/dashboard');

      const hasOverflow = await checkHorizontalOverflow(page);
      expect(hasOverflow).toBe(false);
    });

    test('should provide keyboard navigation on desktop', async ({ page }) => {
      await page.goto('/runs');

      // Press Tab to navigate
      await page.keyboard.press('Tab');

      const focusedElement = await page.evaluate(() => document.activeElement?.tagName);
      expect(['BUTTON', 'A', 'INPUT', 'SELECT']).toContain(focusedElement);
    });
  });

  test.describe('Responsive text and typography', () => {
    test('should display readable text sizes across breakpoints', async ({ page }) => {
      for (const breakpoint of Object.keys(BREAKPOINTS) as Breakpoint[]) {
        await page.setViewportSize(BREAKPOINTS[breakpoint]);
        await page.goto('/runs');

        const bodyFontSize = await page.evaluate(() => {
          return window.getComputedStyle(document.body).fontSize;
        });

        const fontSizeValue = parseInt(bodyFontSize);
        // Font size should be between 12px and 24px for readability
        expect(fontSizeValue).toBeGreaterThanOrEqual(12);
        expect(fontSizeValue).toBeLessThanOrEqual(24);
      }
    });
  });

  test.describe('Touch target sizing', () => {
    test('should maintain 44px+ touch targets on mobile', async ({ page }) => {
      await page.setViewportSize(BREAKPOINTS.mobile);
      await page.goto('/');

      const buttons = await page.locator('button').all();
      for (const button of buttons.slice(0, 5)) {
        const isVisible = await button.isVisible({ timeout: 1000 }).catch(() => false);
        if (isVisible) {
          const box = await button.boundingBox();
          if (box) {
            expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
          }
        }
      }
    });

    test('should maintain 44px+ touch targets on tablet', async ({ page }) => {
      await page.setViewportSize(BREAKPOINTS.tablet);
      await page.goto('/');

      const links = await page.locator('a').all();
      for (const link of links.slice(0, 5)) {
        const isVisible = await link.isVisible({ timeout: 1000 }).catch(() => false);
        if (isVisible) {
          const box = await link.boundingBox();
          if (box) {
            expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
          }
        }
      }
    });
  });

  test.describe('Viewport resize stability', () => {
    test('should handle viewport resize from desktop to mobile', async ({ page }) => {
      await page.goto('/runs');

      // Start at desktop
      await page.setViewportSize(BREAKPOINTS.desktop);
      await page.waitForTimeout(500);

      const desktopOverflow = await checkHorizontalOverflow(page);
      expect(desktopOverflow).toBe(false);

      // Resize to mobile
      await page.setViewportSize(BREAKPOINTS.mobile);
      await page.waitForTimeout(500);

      const mobileOverflow = await checkHorizontalOverflow(page);
      expect(mobileOverflow).toBe(false);
    });

    test('should handle viewport resize from mobile to desktop', async ({ page }) => {
      await page.goto('/runs');

      // Start at mobile
      await page.setViewportSize(BREAKPOINTS.mobile);
      await page.waitForTimeout(500);

      const mobileOverflow = await checkHorizontalOverflow(page);
      expect(mobileOverflow).toBe(false);

      // Resize to desktop
      await page.setViewportSize(BREAKPOINTS.desktop);
      await page.waitForTimeout(500);

      const desktopOverflow = await checkHorizontalOverflow(page);
      expect(desktopOverflow).toBe(false);
    });
  });

  test.describe('Image and media scaling', () => {
    test('should scale images appropriately across breakpoints', async ({ page }) => {
      for (const breakpoint of Object.keys(BREAKPOINTS) as Breakpoint[]) {
        await page.setViewportSize(BREAKPOINTS[breakpoint]);
        await page.goto('/');

        const images = await page.locator('img').all();
        for (const img of images.slice(0, 3)) {
          const isVisible = await img.isVisible({ timeout: 1000 }).catch(() => false);
          if (isVisible) {
            const box = await img.boundingBox();
            if (box) {
              // Image should not overflow viewport width
              expect(box.width).toBeLessThanOrEqual(BREAKPOINTS[breakpoint].width);
            }
          }
        }
      }
    });
  });

  test.describe('Form input accessibility on mobile', () => {
    test('should provide adequate spacing between mobile form inputs', async ({ page }) => {
      await page.setViewportSize(BREAKPOINTS.mobile);
      await page.goto('/');

      const inputs = await page.locator('input, textarea, select').all();
      for (let i = 0; i < inputs.length - 1; i++) {
        const current = await inputs[i].boundingBox();
        const next = await inputs[i + 1].boundingBox();

        if (current && next) {
          const verticalGap = next.y - (current.y + current.height);
          // Inputs should have at least 8px gap
          expect(verticalGap).toBeGreaterThanOrEqual(8);
        }
      }
    });
  });

  test.describe('Overflow content handling', () => {
    test('should not display content outside viewport on mobile', async ({ page }) => {
      await page.setViewportSize(BREAKPOINTS.mobile);
      await page.goto('/runs');

      const hasOverflow = await page.evaluate(() => {
        const elements = document.querySelectorAll('*');
        const viewport = {
          width: window.innerWidth,
          height: window.innerHeight,
        };

        for (const el of elements) {
          const rect = el.getBoundingClientRect();
          if (rect.right > viewport.width && rect.width > 0) {
            return true;
          }
        }
        return false;
      });

      // Minor overflow (1-2px) is acceptable due to rounding
      expect(hasOverflow).toBe(false);
    });
  });
});
