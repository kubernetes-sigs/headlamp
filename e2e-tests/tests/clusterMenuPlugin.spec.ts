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

test('plugin cluster actions do not replace the built-in removal action', async ({ page }) => {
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
        (window as any).pluginLib.registerClusterProviderMenuItem(
          ({ handleMenuClose }: { handleMenuClose: () => void }) =>
            (window as any).pluginLib.React.createElement(
              (window as any).pluginLib.MuiMaterial.MenuItem,
              {
                onClick: () => {
                  (window as any).__pluginClusterAction = true;
                  handleMenuClose();
                },
              },
              'Plugin cluster action'
            )
        );
      }
      return result;
    }) as typeof Object.defineProperty;
  });
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [
          {
            name: 'removable',
            auth_type: '',
            meta_data: { source: 'dynamic_cluster' },
          },
          {
            name: 'other',
            auth_type: '',
            meta_data: { source: 'dynamic_cluster' },
          },
        ],
        clusterSources: [],
        isDynamicClusterEnabled: true,
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/cluster/**', route => route.fulfill({ json: {} }));

  await page.goto('/');
  const row = page.locator('table tbody tr', { hasText: 'removable' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Actions' }).click();

  await expect(page.getByRole('menuitem', { name: 'Remove Cluster' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Plugin cluster action' }).click();
  expect(await page.evaluate(() => (window as any).__pluginClusterAction)).toBe(true);
});
