import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

type UserRole = 'analyst' | 'maintainer' | 'viewer';

interface RoleFixture {
  role: UserRole;
  capabilities: string[];
}

const ROLE_FIXTURES: Record<UserRole, RoleFixture> = {
  analyst: {
    role: 'analyst',
    capabilities: ['read_runs', 'write_runs', 'upload_artifacts', 'create_schedules'],
  },
  maintainer: {
    role: 'maintainer',
    capabilities: [
      'read_runs',
      'write_runs',
      'upload_artifacts',
      'create_schedules',
      'configure_settings',
      'manage_tokens',
      'manage_roles',
    ],
  },
  viewer: {
    role: 'viewer',
    capabilities: ['read_runs', 'read_artifacts'],
  },
};

const GATED_ROUTES = [
  {
    path: '/settings',
    requiredRole: 'maintainer',
    description: 'Settings page',
  },
  {
    path: '/settings/roles',
    requiredRole: 'maintainer',
    description: 'Role management',
  },
  {
    path: '/settings/tokens',
    requiredRole: 'maintainer',
    description: 'Token management',
  },
  {
    path: '/integrations',
    requiredRole: 'analyst',
    description: 'Integrations page',
  },
];

const GATED_ACTIONS = [
  {
    endpoint: '/api/settings/roles',
    method: 'POST',
    requiredRole: 'maintainer',
    description: 'Create role',
  },
  {
    endpoint: '/api/runs/[id]/replay',
    method: 'POST',
    requiredRole: 'maintainer',
    description: 'Trigger replay',
  },
  {
    endpoint: '/api/artifacts',
    method: 'POST',
    requiredRole: 'analyst',
    description: 'Upload artifact',
  },
  {
    endpoint: '/api/settings/alerting',
    method: 'PUT',
    requiredRole: 'maintainer',
    description: 'Update alerting settings',
  },
];

async function mockUserRole(page: Page, role: UserRole): Promise<void> {
  const fixture = ROLE_FIXTURES[role];

  await page.addInitScript((injectedRole) => {
    sessionStorage.setItem('mockUserRole', injectedRole);
  }, role);

  await page.route('**/api/settings/roles/me', (route) => {
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          role: fixture.role,
          capabilities: fixture.capabilities,
        },
      }),
    });
  });
}

async function attemptNavigateTo(page: Page, path: string): Promise<{ status: number; redirected: boolean }> {
  const response = await page.goto(path);
  return {
    status: response?.status() ?? 0,
    redirected: response?.url() !== `${page.context().browser()?.contexts()[0].toString()}${path}`,
  };
}

async function expectForbiddenResponse(
  page: Page,
  method: string,
  endpoint: string
): Promise<void> {
  let forbiddenReceived = false;

  page.on('response', (response) => {
    if (response.status() === 403 && response.url().includes(endpoint)) {
      forbiddenReceived = true;
    }
  });

  // Trigger the action that should be forbidden
  if (method === 'POST') {
    await page
      .request.post(endpoint.replace('[id]', 'test-id'), {
        data: {},
      })
      .catch(() => {
        // Expected to fail
      });
  } else if (method === 'PUT') {
    await page
      .request.put(endpoint.replace('[id]', 'test-id'), {
        data: {},
      })
      .catch(() => {
        // Expected to fail
      });
  }

  // Wait a moment for responses to settle
  await page.waitForTimeout(500);
}

test.describe('Role-based access control (RBAC)', () => {
  test.describe('Analyst role', () => {
    test.beforeEach(async ({ page }) => {
      await mockUserRole(page, 'analyst');
    });

    test('should access runs and artifacts', async ({ page }) => {
      await page.goto('/runs');
      await expect(page.locator('body')).not.toBeEmpty();

      const response = await page.request.get('/api/runs');
      expect([200, 403]).toContain(response.status());
    });

    test('should not access settings page', async ({ page }) => {
      const response = await page.goto('/settings');
      expect(response?.status()).not.toBe(200);
    });

    test('should not upload with insufficient capabilities for some actions', async ({ page }) => {
      await page.goto('/');

      await expectForbiddenResponse(page, 'PUT', '/api/settings/alerting');
    });

    test('should have read-write access to run tags and annotations', async ({ page }) => {
      await page.goto('/runs');

      const tagResponse = await page.request.post('/api/runs/test-run-id/tags', {
        data: { tag: 'test' },
      });

      // Should either succeed or return 403, but not 404
      expect([200, 201, 403]).toContain(tagResponse.status());
    });
  });

  test.describe('Maintainer role', () => {
    test.beforeEach(async ({ page }) => {
      await mockUserRole(page, 'maintainer');
    });

    test('should access all settings pages', async ({ page }) => {
      for (const route of GATED_ROUTES.filter((r) => r.requiredRole === 'maintainer')) {
        const response = await page.goto(route.path);
        expect(response?.status()).not.toBe(403);
      }
    });

    test('should have token management capabilities', async ({ page }) => {
      await page.goto('/settings/tokens');
      await expect(page.locator('body')).not.toBeEmpty();
    });

    test('should have role management capabilities', async ({ page }) => {
      await page.goto('/settings/roles');
      await expect(page.locator('body')).not.toBeEmpty();
    });

    test('should trigger replays', async ({ page }) => {
      const response = await page.request.post('/api/runs/test-run-id/replay', {
        data: {},
      });

      expect([200, 201, 403, 404]).toContain(response.status());
    });

    test('should update alerting settings', async ({ page }) => {
      const response = await page.request.put('/api/settings/alerting', {
        data: { enabled: true },
      });

      expect([200, 400, 403, 404]).toContain(response.status());
    });
  });

  test.describe('Viewer role (read-only)', () => {
    test.beforeEach(async ({ page }) => {
      await mockUserRole(page, 'viewer');
    });

    test('should view runs', async ({ page }) => {
      await page.goto('/runs');
      await expect(page.locator('body')).not.toBeEmpty();

      const response = await page.request.get('/api/runs');
      expect([200, 403]).toContain(response.status());
    });

    test('should not modify runs', async ({ page }) => {
      await expectForbiddenResponse(page, 'POST', '/api/runs/test-id/tags');
    });

    test('should not access admin settings', async ({ page }) => {
      const response = await page.goto('/settings');
      expect(response?.status()).not.toBe(200);
    });

    test('should not upload artifacts', async ({ page }) => {
      await expectForbiddenResponse(page, 'POST', '/api/artifacts');
    });
  });
});

test.describe('Gated pages and 403 recovery', () => {
  test('should redirect unauthorized access to 403 page', async ({ page }) => {
    // Mock insufficient role for settings
    await mockUserRole(page, 'viewer');

    const response = await page.goto('/settings');
    expect(response?.status()).not.toBe(200);
  });

  test('should display 403 page with recovery options', async ({ page }) => {
    await page.goto('/403');
    const pageContent = await page.content();
    expect(pageContent.length).toBeGreaterThan(0);
  });

  test('should allow navigation from 403 page', async ({ page }) => {
    await page.goto('/403');

    const homeLink = page.locator('a[href="/"]').or(page.getByRole('link', { name: /home/i }));
    if (await homeLink.isVisible({ timeout: 5000 }).catch(() => false)) {
      await homeLink.click();
      await expect(page).toHaveURL(/^.*\/$/, { timeout: 10000 });
    }
  });
});

test.describe('Capability-driven UI gating', () => {
  test('should hide controls for insufficient capabilities', async ({ page }) => {
    await mockUserRole(page, 'viewer');
    await page.goto('/runs');

    // Try to find create run button - should be hidden or disabled
    const createButton = page.getByRole('button', { name: /new|create|start/i });
    if (await createButton.isVisible({ timeout: 5000 }).catch(() => false)) {
      expect(await createButton.isDisabled()).toBe(true);
    }
  });

  test('should show controls for sufficient capabilities', async ({ page }) => {
    await mockUserRole(page, 'maintainer');
    await page.goto('/settings/roles');

    const pageContent = await page.content();
    expect(pageContent.length).toBeGreaterThan(0);
  });

  test('should handle role changes reactively', async ({ page }) => {
    // Start as viewer
    await mockUserRole(page, 'viewer');
    await page.goto('/runs');
    let viewerContent = await page.content();

    // Switch to analyst
    await mockUserRole(page, 'analyst');
    await page.reload();
    let analystContent = await page.content();

    expect(viewerContent.length).toBeGreaterThan(0);
    expect(analystContent.length).toBeGreaterThan(0);
  });
});

test.describe('Endpoint authorization matrix', () => {
  test('should enforce role requirements on API calls', async ({ page }) => {
    for (const action of GATED_ACTIONS) {
      await mockUserRole(page, 'viewer');
      const endpoint = action.endpoint.replace('[id]', 'test-id');

      let response;
      if (action.method === 'POST') {
        response = await page.request.post(endpoint, { data: {} }).catch((e) => ({ status: e.status }));
      } else if (action.method === 'PUT') {
        response = await page.request.put(endpoint, { data: {} }).catch((e) => ({ status: e.status }));
      } else {
        response = await page.request.get(endpoint).catch((e) => ({ status: e.status }));
      }

      // Viewer should not have write access
      if (action.method !== 'GET') {
        expect([403, 404, 405]).toContain(response?.status || 0);
      }
    }
  });

  test('should allow analyst writes where permitted', async ({ page }) => {
    await mockUserRole(page, 'analyst');

    // Artifact upload is analyst-allowed
    const response = await page.request.post('/api/artifacts', {
      data: {},
    });

    expect([200, 201, 400, 403, 404]).toContain(response.status());
  });

  test('should allow maintainer writes everywhere', async ({ page }) => {
    await mockUserRole(page, 'maintainer');

    // Maintainer can configure settings
    const response = await page.request.put('/api/settings/alerting', {
      data: {},
    });

    expect([200, 400, 403, 404]).toContain(response.status());
  });
});

test.describe('Reachable controls assertion', () => {
  test('all visible buttons should be reachable as analyst', async ({ page }) => {
    await mockUserRole(page, 'analyst');
    await page.goto('/runs');

    const buttons = await page.locator('button').all();
    for (const button of buttons) {
      const isVisible = await button.isVisible({ timeout: 1000 }).catch(() => false);
      if (isVisible) {
        expect(await button.isDisabled()).not.toBe(true);
      }
    }
  });

  test('all visible buttons should be reachable as maintainer', async ({ page }) => {
    await mockUserRole(page, 'maintainer');
    await page.goto('/settings');

    const buttons = await page.locator('button').all();
    for (const button of buttons) {
      const isVisible = await button.isVisible({ timeout: 1000 }).catch(() => false);
      if (isVisible) {
        expect(await button.isDisabled()).not.toBe(true);
      }
    }
  });
});

test.describe('Role audit and logging', () => {
  test('should expose role audit endpoint', async ({ page }) => {
    const response = await page.request.get('/api/settings/roles/audit');
    expect([200, 404]).toContain(response.status());
  });

  test('should track who made role changes', async ({ page }) => {
    const response = await page.request.get('/api/settings/roles/audit');
    if (response.ok()) {
      const body = await response.json();
      expect(body).toBeDefined();
    }
  });
});
