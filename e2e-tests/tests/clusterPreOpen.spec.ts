/*
 * Copyright 2025 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { expect, Page, test } from '@playwright/test';

async function mockHeadlamp(page: Page, clusters = [{ name: 'test', auth_type: '' }]) {
  let clusterRequests = 0;
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters,
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/clusters/**', route => {
    clusterRequests += 1;
    return route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } });
  });
  return { clusterRequests: () => clusterRequests };
}

test('cluster pre-open preparation gates cluster rendering and reports progress', async ({
  page,
}) => {
  await mockHeadlamp(page);
  await page.addInitScript(() => {
    const defineProperty = Object.defineProperty;
    Object.defineProperty = ((
      target: object,
      property: PropertyKey,
      attributes: PropertyDescriptor
    ) => {
      const result = defineProperty(target, property, attributes);
      if (target === window && property === 'pluginLib') {
        Object.defineProperty = defineProperty;
        let finishPreparation: () => void;
        const preparation = new Promise<void>(resolve => {
          finishPreparation = resolve;
        });
        (window as any).__finishClusterPreparation = finishPreparation!;
        (window as any).pluginLib.registerClusterProviderPreOpen(
          async ({ reportProgress }: { reportProgress?: (message: string) => void }) => {
            reportProgress?.('Starting secure cluster proxy');
            await preparation;
          }
        );
      }
      return result;
    }) as typeof Object.defineProperty;
  });

  await page.goto('/c/test');

  await expect(page.getByRole('dialog', { name: 'Connecting to "test"' })).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Starting secure cluster proxy');

  await page.evaluate(() => (window as any).__finishClusterPreparation());

  await expect(page.getByRole('dialog', { name: 'Connecting to "test"' })).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
});

test('failed preparation blocks requests and can be retried without reloading', async ({
  page,
}) => {
  const requests = await mockHeadlamp(page);
  await page.addInitScript(() => {
    const defineProperty = Object.defineProperty;
    Object.defineProperty = ((
      target: object,
      property: PropertyKey,
      attributes: PropertyDescriptor
    ) => {
      const result = defineProperty(target, property, attributes);
      if (target === window && property === 'pluginLib') {
        Object.defineProperty = defineProperty;
        (window as any).__allowPreparation = false;
        (window as any).pluginLib.registerClusterProviderPreOpen(async () => {
          if (!(window as any).__allowPreparation) {
            throw new Error('proxy unavailable');
          }
        });
      }
      return result;
    }) as typeof Object.defineProperty;
  });

  await page.goto('/c/test');

  const error = page.getByRole('heading', { name: 'Could not open cluster' });
  await expect(error).toBeVisible();
  await expect(page.getByText('proxy unavailable', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to clusters' })).toBeVisible();
  expect(requests.clusterRequests()).toBe(0);

  await page.evaluate(() => {
    (window as any).__allowPreparation = true;
  });
  await page.getByRole('button', { name: 'Retry' }).click();

  await expect(error).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
  await expect.poll(() => requests.clusterRequests()).toBeGreaterThan(0);
});

test('initial stored-config failures show retry and recover before opening', async ({ page }) => {
  let parsingAvailable = false;
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/parseKubeConfig', route =>
    parsingAvailable
      ? route.fulfill({
          json: { clusters: [{ name: 'stored', auth_type: '' }] },
        })
      : route.fulfill({ status: 500, body: 'stored parse unavailable' })
  );
  await page.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );

  await page.goto('/');
  await page.evaluate(async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: token
`);
    await (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig);
  });

  await page.goto('/c/stored');
  const error = page.getByRole('heading', { name: 'Could not open cluster' });
  await expect(error).toBeVisible();
  await expect(
    page.getByText('Internal Server Error - stored parse unavailable', { exact: true })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to clusters' })).toBeVisible();

  parsingAvailable = true;
  await page.getByRole('button', { name: 'Retry' }).click();

  await expect(error).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
});

test('a direct settings target stays actionable when backend configuration fails', async ({
  page,
}) => {
  await page.route('**/config', route =>
    route.fulfill({ status: 500, body: 'configuration unavailable' })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));

  await page.goto('/settings/cluster?c=test');

  await expect(page.getByRole('heading', { name: 'Could not open cluster' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to clusters' })).toBeVisible();
});

test('back to clusters escapes an initial stored-config failure', async ({ page }) => {
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/parseKubeConfig', route =>
    route.fulfill({ status: 500, body: 'stored parse unavailable' })
  );

  await page.goto('/');
  await page.evaluate(async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: token
`);
    await (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig);
  });
  await page.goto('/c/stored');
  await expect(page.getByRole('heading', { name: 'Could not open cluster' })).toBeVisible();

  await page.getByRole('link', { name: 'Back to clusters' }).click();

  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Could not open cluster' })).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
});

test('same-metadata stored connection replacement reruns preparation', async ({ page }) => {
  test.setTimeout(25_000);
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/parseKubeConfig', route =>
    route.fulfill({ json: { clusters: [{ name: 'stored', auth_type: '' }] } })
  );
  await page.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );
  await page.addInitScript(() => {
    const defineProperty = Object.defineProperty;
    Object.defineProperty = ((
      target: object,
      property: PropertyKey,
      attributes: PropertyDescriptor
    ) => {
      const result = defineProperty(target, property, attributes);
      if (target === window && property === 'pluginLib') {
        Object.defineProperty = defineProperty;
        (window as any).__preparationAttempts = 0;
        (window as any).pluginLib.registerClusterProviderPreOpen(async () => {
          (window as any).__preparationAttempts += 1;
        });
      }
      return result;
    }) as typeof Object.defineProperty;
  });

  await page.goto('/');
  await page.evaluate(async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
    certificate-authority-data: b2xk
    proxy-url: http://127.0.0.1:9000
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: token
`);
    await (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig);
  });
  await page.goto('/c/stored');
  await expect.poll(() => page.evaluate(() => (window as any).__preparationAttempts)).toBe(1);

  await page.evaluate(async () => {
    const kubeconfig = btoa(`apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
    certificate-authority-data: bmV3
    proxy-url: http://127.0.0.1:9001
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: token
`);
    await (window as any).pluginLib.stateless.findAndReplaceKubeconfig('stored', kubeconfig);
  });

  await expect
    .poll(() => page.evaluate(() => (window as any).__preparationAttempts), {
      timeout: 15_000,
    })
    .toBe(2);
});

test('a retained tab does not adopt an unprepared kubeconfig replacement from another tab', async ({
  context,
  page,
}) => {
  test.setTimeout(30_000);
  const original = Buffer.from(
    `apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: original
`,
    'utf8'
  ).toString('base64');
  const replacement = Buffer.from(
    `apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://replacement.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: replacement
`,
    'utf8'
  ).toString('base64');
  const requestKubeconfigs: Array<string | undefined> = [];
  await context.addInitScript(() => {
    const defineProperty = Object.defineProperty;
    Object.defineProperty = ((
      target: object,
      property: PropertyKey,
      attributes: PropertyDescriptor
    ) => {
      const result = defineProperty(target, property, attributes);
      if (target === window && property === 'pluginLib') {
        Object.defineProperty = defineProperty;
        (window as any).pluginLib.registerClusterProviderPreOpen(async () => {});
      }
      return result;
    }) as typeof Object.defineProperty;
  });
  await context.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await context.route('**/plugins', route => route.fulfill({ json: [] }));
  await context.route('**/parseKubeConfig', route =>
    route.fulfill({ json: { clusters: [{ name: 'stored', auth_type: '' }] } })
  );
  await page.route('**/clusters/**', route => {
    requestKubeconfigs.push(route.request().headers().kubeconfig);
    return route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } });
  });
  const otherTab = await context.newPage();
  await otherTab.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );

  await page.goto('/');
  await page.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig),
    original
  );
  await page.goto('/c/stored');
  await expect(page.getByRole('main')).toBeVisible();

  await otherTab.goto('/');
  await otherTab.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.findAndReplaceKubeconfig('stored', kubeconfig),
    replacement
  );
  requestKubeconfigs.length = 0;
  await page.evaluate(() => {
    history.pushState({}, '', '/c/stored/services');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect.poll(() => requestKubeconfigs.length).toBeGreaterThan(0);

  expect(requestKubeconfigs).not.toContain(replacement);
  expect(requestKubeconfigs.filter(Boolean).every(kubeconfig => kubeconfig === original)).toBe(
    true
  );
  await otherTab.close();
});

test('a kubeconfig changed during a pending hook restarts preparation', async ({
  context,
  page,
}) => {
  test.setTimeout(30_000);
  const original = Buffer.from(
    `apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: original
`,
    'utf8'
  ).toString('base64');
  const replacement = Buffer.from(
    `apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://replacement.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: replacement
`,
    'utf8'
  ).toString('base64');
  const requestKubeconfigs: Array<string | undefined> = [];
  await context.addInitScript(() => {
    const defineProperty = Object.defineProperty;
    Object.defineProperty = ((
      target: object,
      property: PropertyKey,
      attributes: PropertyDescriptor
    ) => {
      const result = defineProperty(target, property, attributes);
      if (target === window && property === 'pluginLib') {
        Object.defineProperty = defineProperty;
        let finishFirstPreparation: () => void;
        const firstPreparation = new Promise<void>(resolve => {
          finishFirstPreparation = resolve;
        });
        (window as any).__finishFirstPreparation = finishFirstPreparation!;
        (window as any).__preparationAttempts = 0;
        (window as any).pluginLib.registerClusterProviderPreOpen(async () => {
          (window as any).__preparationAttempts += 1;
          if ((window as any).__preparationAttempts === 1) {
            await firstPreparation;
          }
        });
      }
      return result;
    }) as typeof Object.defineProperty;
  });
  await context.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await context.route('**/plugins', route => route.fulfill({ json: [] }));
  await context.route('**/parseKubeConfig', route =>
    route.fulfill({ json: { clusters: [{ name: 'stored', auth_type: '' }] } })
  );
  await page.route('**/clusters/**', route => {
    requestKubeconfigs.push(route.request().headers().kubeconfig);
    return route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } });
  });
  const otherTab = await context.newPage();
  await otherTab.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );

  await page.goto('/');
  await page.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig),
    original
  );
  await page.goto('/c/stored');
  await expect.poll(() => page.evaluate(() => (window as any).__preparationAttempts)).toBe(1);

  await otherTab.goto('/');
  await otherTab.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.findAndReplaceKubeconfig('stored', kubeconfig),
    replacement
  );
  await page.evaluate(() => (window as any).__finishFirstPreparation());

  await expect(
    page.getByText('Stored kubeconfig changed during cluster preparation.', { exact: true })
  ).toBeVisible();
  expect(requestKubeconfigs).toEqual([]);
  await expect
    .poll(() => page.evaluate(() => (window as any).__preparationAttempts), {
      timeout: 15_000,
    })
    .toBe(2);
  await expect(page.getByRole('main')).toBeVisible();
  await expect.poll(() => requestKubeconfigs.length).toBeGreaterThan(0);
  expect(requestKubeconfigs.filter(Boolean).every(value => value === replacement)).toBe(true);
  await otherTab.close();
});

test('a hook can publish an authorized credential-only refresh', async ({ page }) => {
  const original = Buffer.from(
    `apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: original
`,
    'utf8'
  ).toString('base64');
  const refreshed = Buffer.from(
    `apiVersion: v1
kind: Config
clusters:
- name: stored
  cluster:
    server: https://stored.example
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: refreshed
`,
    'utf8'
  ).toString('base64');
  const requestKubeconfigs: Array<string | undefined> = [];
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/parseKubeConfig', route =>
    route.fulfill({ json: { clusters: [{ name: 'stored', auth_type: '' }] } })
  );
  await page.route('**/clusters/**', route => {
    requestKubeconfigs.push(route.request().headers().kubeconfig);
    return route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } });
  });
  await page.addInitScript(refreshedKubeconfig => {
    const defineProperty = Object.defineProperty;
    Object.defineProperty = ((
      target: object,
      property: PropertyKey,
      attributes: PropertyDescriptor
    ) => {
      const result = defineProperty(target, property, attributes);
      if (target === window && property === 'pluginLib') {
        Object.defineProperty = defineProperty;
        (window as any).pluginLib.registerClusterProviderPreOpen(async () => {
          (window as any).__credentialHookRuns = ((window as any).__credentialHookRuns || 0) + 1;
          if (!(window as any).__credentialsRefreshed) {
            (window as any).__credentialsRefreshed = true;
            await (window as any).pluginLib.stateless.findAndReplaceKubeconfig(
              'stored',
              refreshedKubeconfig
            );
          }
        });
      }
      return result;
    }) as typeof Object.defineProperty;
  }, refreshed);

  await page.goto('/');
  await page.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig),
    original
  );
  await page.goto('/c/stored');

  await expect(page.getByRole('main')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__credentialsRefreshed)).toBe(true);
  await expect.poll(() => requestKubeconfigs.length).toBeGreaterThan(0);
  expect(requestKubeconfigs.filter(Boolean).every(value => value === refreshed)).toBe(true);
  await page.waitForTimeout(11_000);
  expect(await page.evaluate(() => (window as any).__credentialHookRuns)).toBe(1);
});

test('a cross-tab token-only change re-prepares a hook-managed cluster', async ({
  context,
  page,
}) => {
  test.setTimeout(30_000);
  const original = Buffer.from(
    `apiVersion: v1
kind: Config
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: original
`,
    'utf8'
  ).toString('base64');
  const refreshed = Buffer.from(
    `apiVersion: v1
kind: Config
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: refreshed
`,
    'utf8'
  ).toString('base64');
  const requestKubeconfigs: Array<string | undefined> = [];
  await context.addInitScript(() => {
    const defineProperty = Object.defineProperty;
    Object.defineProperty = ((
      target: object,
      property: PropertyKey,
      attributes: PropertyDescriptor
    ) => {
      const result = defineProperty(target, property, attributes);
      if (target === window && property === 'pluginLib') {
        Object.defineProperty = defineProperty;
        (window as any).__preparationAttempts = 0;
        (window as any).pluginLib.registerClusterProviderPreOpen(async () => {
          (window as any).__preparationAttempts += 1;
        });
      }
      return result;
    }) as typeof Object.defineProperty;
  });
  await context.route('**/config', route =>
    route.fulfill({
      json: { clusters: [], clusterSources: [], isDynamicClusterEnabled: true },
    })
  );
  await context.route('**/plugins', route => route.fulfill({ json: [] }));
  await context.route('**/parseKubeConfig', route =>
    route.fulfill({ json: { clusters: [{ name: 'stored', auth_type: '' }] } })
  );
  await page.route('**/clusters/**', route => {
    requestKubeconfigs.push(route.request().headers().kubeconfig);
    return route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } });
  });
  const otherTab = await context.newPage();
  await otherTab.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );

  await page.goto('/');
  await page.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig),
    original
  );
  await page.goto('/c/stored');
  await expect.poll(() => page.evaluate(() => (window as any).__preparationAttempts)).toBe(1);

  await otherTab.goto('/');
  await otherTab.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.findAndReplaceKubeconfig('stored', kubeconfig),
    refreshed
  );
  await expect
    .poll(() => page.evaluate(() => (window as any).__preparationAttempts), {
      timeout: 15_000,
    })
    .toBe(2);
  requestKubeconfigs.length = 0;
  await page.evaluate(() => {
    history.pushState({}, '', '/c/stored/services');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect.poll(() => requestKubeconfigs.length).toBeGreaterThan(0);
  expect(requestKubeconfigs.filter(Boolean).every(value => value === refreshed)).toBe(true);
  await otherTab.close();
});

test('an open cluster without hooks adopts the next accepted stored revision', async ({
  context,
  page,
}) => {
  test.setTimeout(30_000);
  const original = Buffer.from(
    `apiVersion: v1
kind: Config
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: original
`,
    'utf8'
  ).toString('base64');
  const refreshed = Buffer.from(
    `apiVersion: v1
kind: Config
contexts:
- name: stored
  context:
    cluster: stored
    user: stored
users:
- name: stored
  user:
    token: refreshed
`,
    'utf8'
  ).toString('base64');
  const requestKubeconfigs: Array<string | undefined> = [];
  await context.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await context.route('**/plugins', route => route.fulfill({ json: [] }));
  await context.route('**/parseKubeConfig', route =>
    route.fulfill({ json: { clusters: [{ name: 'stored', auth_type: '' }] } })
  );
  await page.route('**/clusters/**', route => {
    requestKubeconfigs.push(route.request().headers().kubeconfig);
    return route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } });
  });
  const otherTab = await context.newPage();
  await otherTab.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );

  await page.goto('/');
  await page.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(kubeconfig),
    original
  );
  await page.goto('/c/stored');
  await expect(page.getByRole('main')).toBeVisible();

  await otherTab.goto('/');
  await otherTab.evaluate(
    async kubeconfig =>
      (window as any).pluginLib.stateless.findAndReplaceKubeconfig('stored', kubeconfig),
    refreshed
  );
  await page.waitForTimeout(11_000);
  requestKubeconfigs.length = 0;
  await page.evaluate(() => {
    history.pushState({}, '', '/c/stored/services');
    dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect.poll(() => requestKubeconfigs.length).toBeGreaterThan(0);

  expect(requestKubeconfigs.filter(Boolean).every(value => value === refreshed)).toBe(true);
  await otherTab.close();
});

for (const [rawName, backendName] of [
  ['team/prod', 'team--prod'],
  ['developer cluster', 'developer__cluster'],
]) {
  test(`pre-open resolves the backend-normalized context ${rawName} as ${backendName}`, async ({
    page,
  }) => {
    const kubeconfig = Buffer.from(
      `apiVersion: v1
kind: Config
contexts:
- name: ${rawName}
  context:
    cluster: ${rawName}
    user: stored
users:
- name: stored
  user:
    token: token
`,
      'utf8'
    ).toString('base64');
    await mockHeadlamp(page, []);
    await page.unroute('**/parseKubeConfig');
    await page.route('**/parseKubeConfig', route =>
      route.fulfill({ json: { clusters: [{ name: backendName, auth_type: '' }] } })
    );
    await page.addInitScript(() => {
      const defineProperty = Object.defineProperty;
      Object.defineProperty = ((
        target: object,
        property: PropertyKey,
        attributes: PropertyDescriptor
      ) => {
        const result = defineProperty(target, property, attributes);
        if (target === window && property === 'pluginLib') {
          Object.defineProperty = defineProperty;
          (window as any).pluginLib.registerClusterProviderPreOpen(async () => {});
        }
        return result;
      }) as typeof Object.defineProperty;
    });

    await page.goto('/');
    await page.evaluate(
      async document =>
        (window as any).pluginLib.stateless.storeStatelessClusterKubeconfig(document),
      kubeconfig
    );
    await page.goto(`/c/${encodeURIComponent(backendName)}`);

    await expect(page.getByRole('main')).toBeVisible();
  });
}
