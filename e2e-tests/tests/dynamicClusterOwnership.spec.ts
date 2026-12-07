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
import { encodeDynamicKubeconfig, serverForCluster } from './dynamicClusterSecurityHelpers';

test('dynamic config is visible only to its validated owner', async ({ request }) => {
  const ownerToken = process.env.HEADLAMP_TEST_TOKEN;
  const otherToken = process.env.HEADLAMP_TEST_ALT_TOKEN;
  test.skip(!ownerToken || !otherToken, 'Two valid Headlamp tokens are required');

  const server = await serverForCluster(request, 'test');
  const clusterName = `private-${Date.now()}`;
  const kubeconfig = encodeDynamicKubeconfig({
    name: clusterName,
    server,
    token: ownerToken,
  });
  const registration = await request.get(`/clusters/${clusterName}/version`, {
    headers: { Authorization: `Bearer ${ownerToken}`, KUBECONFIG: kubeconfig },
  });
  expect(registration.status()).toBe(200);

  const ownerConfig = await request.get('/config', {
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      'X-HEADLAMP-USER-ID': 'forged-other-user',
    },
  });
  expect(
    (await ownerConfig.json()).clusters.map((cluster: { name: string }) => cluster.name)
  ).toContain(clusterName);

  const otherConfig = await request.get('/config', {
    headers: {
      Authorization: `Bearer ${otherToken}`,
      'X-HEADLAMP-USER-ID': 'forged-other-user',
    },
  });
  expect(
    (await otherConfig.json()).clusters.map((cluster: { name: string }) => cluster.name)
  ).not.toContain(clusterName);
});
