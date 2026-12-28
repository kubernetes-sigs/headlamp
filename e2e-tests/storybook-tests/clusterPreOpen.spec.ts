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

test('renders preparation progress in Storybook without cluster data', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/iframe.html?id=app-clusterpreopenstatus--preparing&viewMode=story', {
    waitUntil: 'commit',
    timeout: 120_000,
  });

  await expect(
    page.getByRole('dialog', { name: 'Connecting to "destination-cluster"' })
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('status')).toHaveText('Starting proxy…', { timeout: 60_000 });
});

test('renders actionable failure states in Storybook', async ({ page }) => {
  await page.goto('/iframe.html?id=app-clusterpreopenstatus--failed&viewMode=story', {
    waitUntil: 'domcontentloaded',
  });

  await expect(page.getByRole('heading', { name: 'Could not open cluster' })).toBeVisible();
  await expect(page.getByText('Proxy exited with code 1', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to clusters' })).toBeVisible();
});
