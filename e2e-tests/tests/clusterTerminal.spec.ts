/*
 * Copyright 2026 The Kubernetes Authors.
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

const terminalToken = process.env.HEADLAMP_TERMINAL_TEST_TOKEN;
const appURL = new URL(process.env.HEADLAMP_TEST_URL || 'http://localhost:3000');
const appPath = appURL.pathname.replace(/\/+$/, '');
const testAppURL = (path: string) => new URL(`${appPath}${path}`, appURL.origin).toString();

test.describe('cluster terminal security', () => {
  test.setTimeout(90_000);

  test.beforeEach(() => {
    test.skip(
      !terminalToken,
      'HEADLAMP_TERMINAL_TEST_TOKEN is required for the cluster terminal E2E test.'
    );
  });

  test('opens a same-cluster terminal under the verified user identity', async ({ page }) => {
    const headlamp = new HeadlampPage(page);
    await headlamp.navigateToCluster('main', terminalToken);
    await page.goto(testAppURL('/c/main/terminal'));

    await expect(page.getByText(/Cluster Terminal: main \(Connected\)/)).toBeVisible({
      timeout: 30_000,
    });

    const terminal = page.getByTestId('cluster-terminal-container');
    await terminal.click();
    await page.keyboard.type("printf 'HEADLAMP_TERMINAL_E2E_%s\\n' VERIFIED");
    await page.keyboard.press('Enter');

    await expect(terminal.locator('.xterm-screen')).toContainText(
      'HEADLAMP_TERMINAL_E2E_VERIFIED',
      { timeout: 60_000 }
    );

    await page.keyboard.type('kubectl get namespace kube-system -o name --request-timeout=10s');
    await page.keyboard.press('Enter');
    await expect(terminal.locator('.xterm-screen')).toContainText('namespace/kube-system', {
      timeout: 30_000,
    });

    await page.keyboard.type('kubectl get secrets -n kube-system --request-timeout=10s');
    await page.keyboard.press('Enter');
    await expect(terminal.locator('.xterm-screen')).toContainText('secrets is forbidden', {
      timeout: 30_000,
    });
  });

  test('does not expose remote or inventory connections for placement', async ({ request }) => {
    const response = await request.get(testAppURL('/config'), {
      headers: {
        'X-HEADLAMP_BACKEND-TOKEN': process.env.HEADLAMP_TEST_BACKEND_TOKEN || 'headlamp',
      },
    });
    expect(response.ok()).toBeTruthy();

    const config = await response.json();
    const inventory = config.clusters.find(
      (cluster: { meta_data?: { source?: string } }) =>
        cluster.meta_data?.source === 'cluster_inventory'
    );
    expect(inventory).toBeTruthy();
    expect(inventory.terminal_enabled).not.toBe(true);
  });
});
