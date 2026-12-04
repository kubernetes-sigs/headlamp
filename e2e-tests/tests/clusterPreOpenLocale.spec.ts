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

test('preparation messages remain localized and accessible in a non-English locale', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('i18nextLng', 'de');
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
          throw new Error('proxy unavailable');
        });
      }
      return result;
    }) as typeof Object.defineProperty;
  });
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

  await page.goto('/c/test');

  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(
    page.getByRole('heading', { name: 'Cluster konnte nicht geöffnet werden' })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Erneut versuchen' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Zurück zu den Clustern' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Could not open cluster' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Back to clusters' })).toHaveCount(0);
});
