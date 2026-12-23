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

import { APIRequestContext, expect, test } from '@playwright/test';
import { encodeDynamicKubeconfig } from './dynamicClusterSecurityHelpers';

const deniedMessage = 'dynamic cluster destination is not allowed';

/**
 * Requests the version of a logged-in stateless cluster that points at server.
 *
 * @param request - Playwright request context for the deployed backend.
 * @param token - Headlamp login token validated by the hosting cluster.
 * @param name - Stateless cluster name.
 * @param server - Kubernetes API server URL of the stateless kubeconfig.
 * @returns The backend response.
 */
async function requestDestination(
  request: APIRequestContext,
  token: string,
  name: string,
  server: string
) {
  return request.get(`/clusters/${name}/version`, {
    headers: {
      Authorization: `Bearer ${token}`,
      KUBECONFIG: encodeDynamicKubeconfig({ name, server }),
    },
  });
}

test.describe('dynamic cluster destination policy', () => {
  const token = process.env.HEADLAMP_TEST_TOKEN ?? '';
  test.skip(!token, 'HEADLAMP_TEST_TOKEN is required');

  // Each target is refused before any connection; an unreachable upstream
  // would instead return 502.
  for (const destination of [
    { name: 'loopback', server: 'https://127.0.0.1:6443' },
    { name: 'ipv4-mapped-loopback', server: 'https://[::ffff:127.0.0.1]:6443' },
    { name: 'ipv4-compatible-loopback', server: 'https://[::7f00:1]:6443' },
    { name: 'metadata', server: 'https://169.254.169.254:443' },
    { name: 'disallowed-port', server: 'http://kubernetes.default.svc:80' },
  ]) {
    test(`denies ${destination.name}`, async ({ request }) => {
      const response = await requestDestination(
        request,
        token,
        destination.name,
        destination.server
      );

      expect(response.status()).toBe(403);
      expect(await response.text()).toContain(deniedMessage);
    });
  }

  test('allows an operator-allowed private API on a default port', async ({ request }) => {
    const response = await requestDestination(
      request,
      token,
      'allowed-private',
      'https://kubernetes.default.svc:443'
    );

    expect(await response.text()).not.toContain(deniedMessage);
    expect(response.status()).not.toBe(403);
  });
});
