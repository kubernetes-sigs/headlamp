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

test('the documented public pre-open hook contract reaches plugins', async ({ page }) => {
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
        (window as any).pluginLib.registerClusterProviderPreOpen(
          async ({
            cluster,
            clusterConf,
            reportProgress,
            signal,
          }: {
            cluster: string;
            clusterConf: unknown;
            reportProgress?: (message: string) => void;
            signal?: AbortSignal;
          }) => {
            (window as any).__documentedPreOpenContext = {
              cluster,
              clusterConf,
              hasReportProgress: typeof reportProgress === 'function',
              hasSignal: signal instanceof AbortSignal,
            };
            reportProgress?.('Reading documented cluster context');
          }
        );
      }
      return result;
    }) as typeof Object.defineProperty;
  });
  await page.route('**/config', route =>
    route.fulfill({
      json: {
        clusters: [{ name: 'test', auth_type: '', meta_data: { source: 'kubeconfig' } }],
        clusterSources: [],
      },
    })
  );
  await page.route('**/plugins', route => route.fulfill({ json: [] }));
  await page.route('**/clusters/**', route =>
    route.fulfill({ json: { apiVersion: 'v1', kind: 'List', items: [] } })
  );

  await page.goto('/c/test');

  await expect(page.getByRole('main')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__documentedPreOpenContext)).toEqual({
    cluster: 'test',
    clusterConf: {
      name: 'test',
      auth_type: '',
      meta_data: { source: 'kubeconfig' },
    },
    hasReportProgress: true,
    hasSignal: true,
  });
});
