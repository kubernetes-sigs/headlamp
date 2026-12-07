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

import { expect, test } from '@playwright/test';
import { HeadlampPage } from './headlampPage';

test('pod debug image field has an accessible name', async ({ page }) => {
  const headlampPage = new HeadlampPage(page);

  await headlampPage.navigateToCluster('test', process.env.HEADLAMP_TEST_TOKEN);
  await headlampPage.navigateTopage('/settings/cluster?c=test', /Cluster Settings/);

  const debugImageInput = page.locator('input[aria-labelledby="debug-image-label"]');
  await expect(debugImageInput).toBeVisible();
  await expect(debugImageInput).toHaveAccessibleName(/.+/);
});

test('administrator node-shell settings apply hidden and disabled modes', async ({ page }) => {
  await page.route('**/config', async route => {
    const response = await route.fetch();
    const config = await response.json();
    const adminSettings = config.adminSettings ?? {};
    const defaults = adminSettings.defaults ?? {};
    const clusters = defaults.clusters ?? {};
    const wildcardDefaults = clusters['*'] ?? {};

    await route.fulfill({
      response,
      json: {
        ...config,
        adminSettings: {
          ...adminSettings,
          defaults: {
            ...defaults,
            clusters: {
              ...clusters,
              '*': {
                ...wildcardDefaults,
                nodeShellTerminal: {
                  linuxImage: { $value: 'managed/debugger:v1', $display: 'disabled' },
                  namespace: { $value: 'managed-shells', $display: 'disabled' },
                  isEnabled: { $value: false, $display: 'hidden' },
                },
              },
            },
          },
        },
      },
    });
  });

  const headlampPage = new HeadlampPage(page);
  await headlampPage.navigateToCluster('test', process.env.HEADLAMP_TEST_TOKEN);
  await headlampPage.navigateTopage('/settings/cluster?c=test', /Cluster Settings/);

  await expect(page.getByLabel('Enable Node Shell')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Linux image' })).toHaveValue(
    'managed/debugger:v1'
  );
  await expect(page.getByRole('textbox', { name: 'Linux image' })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: 'Namespace', exact: true })).toHaveValue(
    'managed-shells'
  );
  await expect(page.getByRole('textbox', { name: 'Namespace', exact: true })).toBeDisabled();
});
