/*
 * Copyright 2026 The Kubernetes Authors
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

import { expect, test } from '@playwright/test';

test('ordinary cluster navigation remains immediate without pre-open providers', async ({
  page,
}) => {
  let clusterRequests = 0;
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [{ name: 'test', auth_type: '' }],
        clusterSources: [],
        isDynamicClusterEnabled: false,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/clusters/**', route => {
    clusterRequests += 1;
    return route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } });
  });

  await page.goto('/c/test/pods');

  await expect(page.getByRole('dialog', { name: 'Connecting to "test"' })).toHaveCount(0);
  await expect(page.getByRole('main')).toBeVisible();
  await expect.poll(() => clusterRequests).toBeGreaterThan(0);
});

for (const [cluster, path] of [
  ['50%off', '/c/50%25off/'],
  ['team+prod', '/c/team%2Bprod/'],
  ['literal%2B', '/c/literal%252B/'],
  [
    'arn:aws:eks:us-east-1:123456789012:cluster/prod',
    '/c/arn%3Aaws%3Aeks%3Aus-east-1%3A123456789012%3Acluster%2Fprod/',
  ],
] as const) {
  test(`Home and reload preserve the cluster identity ${cluster}`, async ({ page }) => {
    await page.route('**/config', route =>
      route.fulfill({
        json: {
          clusters: [
            { name: cluster, auth_type: '' },
            { name: 'other', auth_type: '' },
          ],
          clusterSources: [],
          isDynamicClusterEnabled: false,
        },
      })
    );
    await page.route('**/plugins', route => route.fulfill({ json: [] }));
    await page.route('**/clusters/**', route =>
      route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
    );

    await page.goto('/');
    const row = page.locator('table tbody tr', { hasText: cluster });
    const link = row.getByRole('link').first();
    await expect(link).toHaveAttribute('href', path);
    await link.click();

    await expect(page).toHaveURL(path);
    await page.reload();
    await expect(page).toHaveURL(path);
    await expect(page.getByRole('main')).toBeVisible();
  });
}

test('query-only namespace navigation retains an encoded cluster pathname', async ({ page }) => {
  const cluster = 'east+west';
  const path = '/c/east%2Bwest/pods';
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [
          { name: cluster, auth_type: '', meta_data: { namespace: 'default' } },
          { name: 'other', auth_type: '' },
        ],
        clusterSources: [],
        isDynamicClusterEnabled: false,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );
  await page.route('**/clusters/**/api/v1/namespaces**', route =>
    route.fulfill({
      json: {
        apiVersion: 'v1',
        kind: 'NamespaceList',
        metadata: { resourceVersion: '1' },
        items: [{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'default' } }],
      },
    })
  );

  await page.goto(path);
  const namespace = page.getByRole('combobox', { name: 'Namespaces' });
  await namespace.click();
  await page.getByRole('option', { name: 'default', exact: true }).click();

  await expect(page).toHaveURL(`${path}?namespace=default`);
  await page.reload();
  await expect(page).toHaveURL(`${path}?namespace=default`);
});

for (const [cluster, path] of [
  ['%41', '/c/%2541/'],
  ['team+prod', '/c/team%2Bprod/'],
  [
    'arn:aws:eks:us-east-1:123456789012:cluster/prod',
    '/c/arn%3Aaws%3Aeks%3Aus-east-1%3A123456789012%3Acluster%2Fprod/',
  ],
] as const) {
  test(`settings preserves the cluster identity ${cluster} when returning to the cluster`, async ({
    page,
  }) => {
    await page.route('**/config', route =>
      route.fulfill({
        json: {
          clusters: [
            { name: cluster, auth_type: '', meta_data: { source: 'kubeconfig' } },
            { name: 'other', auth_type: '' },
          ],
          clusterSources: [],
          isDynamicClusterEnabled: false,
        },
      })
    );
    await page.route('**/plugins', route => route.fulfill({ json: [] }));
    await page.route('**/clusters/**', route =>
      route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
    );

    await page.goto(`/settings/cluster?c=${encodeURIComponent(cluster)}`);
    await expect(page.getByRole('link', { name: 'Go to cluster' })).toHaveAttribute('href', path);
  });
}
