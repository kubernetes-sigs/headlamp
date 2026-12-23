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
import { HeadlampPage } from './headlampPage';

// The prerelease Pods live on "test2", the only cluster running the Kubernetes 1.38
// prerelease, so "test" can keep the main suite on a stable release.
test.describe('Kubernetes prerelease Pod details', () => {
  test.skip(process.env.HEADLAMP_K8S_PRERELEASE_E2E !== 'true', 'Requires the prerelease cluster');

  test('shows Pod-level resources and the configured stop signal', async ({ page }) => {
    const headlamp = new HeadlampPage(page);
    await headlamp.navigateToCluster('test2', process.env.HEADLAMP_TEST2_TOKEN);
    await headlamp.navigateTopage('/c/test2/pods/kubernetes-prerelease/prerelease-resources');

    await expect(page.getByText('Pod Resources', { exact: true })).toBeVisible();
    await expect(page.getByRole('row', { name: /cpu.*250m.*1/ })).toBeVisible();
    await expect(page.getByRole('row', { name: /memory.*128Mi.*256Mi/ })).toBeVisible();
    await expect(page.getByText('Stop Signal', { exact: true })).toBeVisible();
    await expect(page.getByText('SIGUSR1', { exact: true })).toBeVisible();
  });

  test('omits optional fields on a Pod without them', async ({ page }) => {
    const headlamp = new HeadlampPage(page);
    await headlamp.navigateToCluster('test2', process.env.HEADLAMP_TEST2_TOKEN);
    await headlamp.navigateTopage('/c/test2/pods/kubernetes-prerelease/prerelease-plain');

    await expect(page.getByText('prerelease-plain').first()).toBeVisible();
    await expect(page.getByText('Pod Resources', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Stop Signal', { exact: true })).toHaveCount(0);
  });
});
