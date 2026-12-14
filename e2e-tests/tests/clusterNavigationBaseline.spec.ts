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
