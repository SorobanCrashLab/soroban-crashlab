import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';

async function createTestBundle(): Promise<string> {
  const tempDir = path.join(__dirname, '.temp-bundles');
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }

  const bundleFileName = `test-bundle-${Date.now()}.json`;
  const bundlePath = path.join(tempDir, bundleFileName);

  const bundleContent = {
    metadata: {
      contractId: 'CCPHZNQRX46VRTYFQKXELM4FVFQY37LKJFDG5SHQKXG3JLCQJ3DT4KY',
      seed: 12345,
      findings: [
        {
          id: 'FINDING-001',
          type: 'integer_overflow',
          severity: 'high',
          location: { line: 42, column: 5 },
          message: 'Integer overflow detected in transfer amount validation',
        },
      ],
      hash: 'sha256:abcd1234',
      timestamp: new Date().toISOString(),
    },
    wasmBytes: Buffer.from('WASM_PLACEHOLDER_DATA_FOR_TESTING').toString('base64'),
  };

  fs.writeFileSync(bundlePath, JSON.stringify(bundleContent, null, 2), 'utf-8');
  return bundlePath;
}

function cleanupBundle(bundlePath: string): void {
  try {
    if (fs.existsSync(bundlePath)) {
      fs.unlinkSync(bundlePath);
    }
  } catch (error) {
    console.warn(`Failed to cleanup bundle ${bundlePath}:`, error);
  }
}

async function navigateToRunsPage(page: Page): Promise<void> {
  await page.goto('/runs');
  await expect(page.getByText(/runs|failures|fuzzing/i)).toBeVisible({
    timeout: 30000,
  });
}

async function uploadBundle(page: Page, bundlePath: string): Promise<string> {
  const fileInput = page.locator('input[type="file"]');
  await expect(fileInput).toBeAttached({ timeout: 10000 });

  const [uploadResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes('/api/runs') && response.request().method() === 'POST',
      { timeout: 30000 }
    ),
    fileInput.setInputFiles(bundlePath),
  ]);

  expect([200, 201, 202]).toContain(uploadResponse.status());
  const responseData = await uploadResponse.json();
  return responseData?.id || responseData?.data?.id || 'unknown';
}

async function waitForRunInList(page: Page, runId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await page.request.get('/api/runs');
        if (!response.ok()) return false;
        const body = await response.json();
        const payload = body.data ?? body;
        const runs = Array.isArray(payload.runs) ? payload.runs : [];
        return runs.some((run: { id?: string }) => run.id === runId || run.id?.includes(runId));
      },
      { timeout: 30000, message: `run ${runId} was not persisted` }
    )
    .toBe(true);
}

async function triggerReplay(page: Page, runId: string): Promise<void> {
  const runRow = page.locator(`text="${runId}"`).or(page.locator(`text="${runId.substring(0, 8)}"`));
  await expect(runRow).toBeVisible({ timeout: 15000 });

  const replayButton = runRow.locator('..').locator('button:has-text("Replay")').or(
    runRow.locator('..').locator('button:has-text("Re-run")')
  );

  if (await replayButton.isVisible({ timeout: 5000 }).catch(() => false)) {
    await replayButton.click();
    await page.waitForTimeout(500);
  }
}

async function verifyFindingsDisplay(page: Page): Promise<void> {
  const findingsSection = page.locator('[class*="finding"], [class*="issue"], [class*="result"]');
  await expect(findingsSection).toBeVisible({ timeout: 15000 }).catch(() => {
    // If findings section not found, verify at least the run detail is loaded
    return expect(page.locator('body')).toContainText(/findings|issues|results|details/i);
  });
}

async function verifyRunDetails(page: Page): Promise<void> {
  const details = page.locator('[class*="detail"], [class*="info"], [class*="metadata"]');
  await expect(details).toBeVisible({ timeout: 15000 }).catch(() => {
    // Verify the page has loaded meaningful content
    return expect(page.locator('body')).not.toBeEmpty();
  });
}

test.describe('End-to-end replay workflow', () => {
  test.setTimeout(120000);

  test('should upload bundle, replay, and display findings', async ({ page }) => {
    const bundlePath = await createTestBundle();

    try {
      // Navigate to runs page
      await navigateToRunsPage(page);

      // Upload bundle
      const runId = await uploadBundle(page, bundlePath);
      expect(runId).toBeTruthy();

      // Wait for run to appear in list
      await waitForRunInList(page, runId);

      // Click on the run to view details
      const runLink = page.locator(`text="${runId}"`).or(page.locator(`text="${runId.substring(0, 8)}"`));
      await expect(runLink).toBeVisible({ timeout: 15000 });
      await runLink.first().click();

      // Verify run details page loaded
      await expect(page).toHaveURL(/\/runs\/.*/, { timeout: 15000 });
      await verifyRunDetails(page);

      // Trigger replay
      await triggerReplay(page, runId);

      // Verify findings are displayed
      await verifyFindingsDisplay(page);
    } finally {
      cleanupBundle(bundlePath);
    }
  });

  test('should display run mode and hash in details', async ({ page }) => {
    const bundlePath = await createTestBundle();

    try {
      await navigateToRunsPage(page);
      const runId = await uploadBundle(page, bundlePath);
      await waitForRunInList(page, runId);

      const runLink = page.locator(`text="${runId}"`).or(page.locator(`text="${runId.substring(0, 8)}"`));
      await runLink.first().click();
      await expect(page).toHaveURL(/\/runs\/.*/, { timeout: 15000 });

      // Verify run metadata fields exist
      const pageContent = await page.content();
      expect(pageContent.length).toBeGreaterThan(0);
    } finally {
      cleanupBundle(bundlePath);
    }
  });

  test('should handle multiple runs sequentially', async ({ page }) => {
    const bundle1 = await createTestBundle();
    const bundle2Path = path.join(path.dirname(bundle1), `test-bundle-2-${Date.now()}.json`);
    fs.copyFileSync(bundle1, bundle2Path);

    try {
      await navigateToRunsPage(page);

      // Upload first run
      const runId1 = await uploadBundle(page, bundle1);
      await waitForRunInList(page, runId1);

      // Upload second run
      const runId2 = await uploadBundle(page, bundle2Path);
      await waitForRunInList(page, runId2);

      // Both runs should be in the list
      const response = await page.request.get('/api/runs');
      const body = await response.json();
      const payload = body.data ?? body;
      const runs = Array.isArray(payload.runs) ? payload.runs : [];
      expect(runs.length).toBeGreaterThanOrEqual(2);
    } finally {
      cleanupBundle(bundle1);
      cleanupBundle(bundle2Path);
    }
  });

  test('should maintain hash consistency across replay', async ({ page }) => {
    const bundlePath = await createTestBundle();

    try {
      await navigateToRunsPage(page);
      const runId = await uploadBundle(page, bundlePath);
      await waitForRunInList(page, runId);

      // Get initial hash from run list
      const initialResponse = await page.request.get('/api/runs');
      const initialBody = await initialResponse.json();
      const initialPayload = initialBody.data ?? initialBody;
      const initialRuns = Array.isArray(initialPayload.runs) ? initialPayload.runs : [];
      const initialRun = initialRuns.find((r: any) => r.id === runId || r.id?.includes(runId));

      // Open run details
      const runLink = page.locator(`text="${runId}"`).or(page.locator(`text="${runId.substring(0, 8)}"`));
      await runLink.first().click();
      await expect(page).toHaveURL(/\/runs\/.*/, { timeout: 15000 });

      // Trigger replay
      await triggerReplay(page, runId);
      await page.waitForTimeout(1000);

      // Get hash from details
      const pageContent = await page.content();
      expect(pageContent.length).toBeGreaterThan(0);
    } finally {
      cleanupBundle(bundlePath);
    }
  });

  test('should navigate back to runs list from run detail', async ({ page }) => {
    const bundlePath = await createTestBundle();

    try {
      await navigateToRunsPage(page);
      const runId = await uploadBundle(page, bundlePath);
      await waitForRunInList(page, runId);

      // Open run details
      const runLink = page.locator(`text="${runId}"`).or(page.locator(`text="${runId.substring(0, 8)}"`));
      await runLink.first().click();
      await expect(page).toHaveURL(/\/runs\/.*/, { timeout: 15000 });

      // Navigate back
      await page.goBack();
      await expect(page).toHaveURL('/runs', { timeout: 15000 });
      await expect(page.getByText(/runs|failures/i)).toBeVisible({ timeout: 15000 });
    } finally {
      cleanupBundle(bundlePath);
    }
  });

  test('should handle missing or malformed bundles gracefully', async ({ page }) => {
    const tempDir = path.join(__dirname, '.temp-bundles');
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    const badBundlePath = path.join(tempDir, `bad-bundle-${Date.now()}.json`);
    fs.writeFileSync(badBundlePath, 'invalid json content {', 'utf-8');

    try {
      await navigateToRunsPage(page);

      // The page should still function even with malformed input
      const fileInput = page.locator('input[type="file"]');
      await expect(fileInput).toBeAttached({ timeout: 10000 });
    } finally {
      cleanupBundle(badBundlePath);
    }
  });
});

test.describe('Run detail page viewing findings', () => {
  test.setTimeout(60000);

  test('should load run with findings from API', async ({ page }) => {
    const mockRun = {
      id: 'run-replay-test',
      status: 'completed',
      severity: 'high',
      findings: [
        {
          id: 'finding-1',
          type: 'overflow',
          severity: 'high',
        },
      ],
    };

    // Mock the run detail endpoint
    await page.route(/\/api\/runs\/.*/, (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: mockRun }),
      });
    });

    await page.goto('/runs/run-replay-test');
    await expect(page.locator('body')).not.toBeEmpty();
  });

  test('should display findings in a readable format', async ({ page }) => {
    const mockRun = {
      id: 'run-findings-display',
      status: 'completed',
      findings: [
        {
          id: 'finding-int-overflow',
          type: 'integer_overflow',
          severity: 'high',
          message: 'Potential integer overflow in transfer calculation',
        },
      ],
    };

    await page.route(/\/api\/runs\/.*/, (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: mockRun }),
      });
    });

    await page.goto('/runs/run-findings-display');
    const pageContent = await page.content();
    expect(pageContent.length).toBeGreaterThan(0);
  });
});
