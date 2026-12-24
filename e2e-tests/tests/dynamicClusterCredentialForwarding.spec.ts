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

/*
 * In a shared deployment every request carries the user's Headlamp login for
 * the hosting cluster. A stateless kubeconfig names its own server, which the
 * caller chooses, so Headlamp must send that login only to the hosting
 * cluster's own API server, verified with the hosting cluster's TLS identity.
 * Any other destination gets only the credentials embedded in its kubeconfig.
 * These tests drive the deployed backend and use the upstream's answer to
 * show which credential actually arrived.
 */

/*
 * The spoke cluster rejects the hosting login, because the hosting cluster
 * signed it. The request carries that login in Authorization and the spoke
 * token inside the kubeconfig, so a 200 proves Headlamp sent the embedded
 * spoke token and did not forward the hosting login to another cluster.
 */
test('untrusted destinations use only connection-bound kubeconfig credentials', async ({
  request,
}) => {
  const hostingToken = process.env.HEADLAMP_TEST_TOKEN;
  const spokeToken = process.env.HEADLAMP_TEST2_TOKEN;
  test.skip(!hostingToken || !spokeToken, 'Hub and spoke tokens are required');

  const server = await serverForCluster(request, 'test2');
  const kubeconfig = encodeDynamicKubeconfig({
    name: 'spoke-bound',
    server,
    token: spokeToken,
  });
  const response = await request.get('/clusters/spoke-bound/api/v1/namespaces', {
    headers: {
      Authorization: `Bearer ${hostingToken}`,
      KUBECONFIG: kubeconfig,
    },
  });

  expect(response.status()).toBe(200);
  expect((await response.json()).items).toBeInstanceOf(Array);
});

test.describe('hosting login forwarding', () => {
  const hostingToken = process.env.HEADLAMP_TEST_TOKEN ?? '';
  test.skip(!hostingToken, 'HEADLAMP_TEST_TOKEN is required');

  test('forwards the login only to the trusted hosting connection', async ({ request }) => {
    // 10.96.0.1:443 is the address of the trusted in-cluster connection. The
    // kubeconfig has no credentials and no CA, yet verifies TLS, so a 200
    // proves Headlamp both forwarded the login and pinned the hosting
    // cluster's CA for this destination.
    const trusted = encodeDynamicKubeconfig({
      name: 'hosting-trusted',
      server: 'https://10.96.0.1:443',
      insecureSkipTLSVerify: false,
    });
    const response = await request.get('/clusters/hosting-trusted/api/v1/namespaces', {
      headers: { Authorization: `Bearer ${hostingToken}`, KUBECONFIG: trusted },
    });

    expect(response.status()).toBe(200);
  });

  test('does not forward the login to another address of the same cluster', async ({ request }) => {
    // The hosting cluster would accept the login token, so a 401 or 403
    // proves the request reached it without that token.
    const untrusted = encodeDynamicKubeconfig({
      name: 'hosting-alias',
      server: 'https://kubernetes.default.svc:443',
    });
    const response = await request.get('/clusters/hosting-alias/api/v1/namespaces', {
      headers: { Authorization: `Bearer ${hostingToken}`, KUBECONFIG: untrusted },
    });

    expect([401, 403]).toContain(response.status());
    expect(await response.text()).not.toContain('dynamic cluster destination is not allowed');
  });

  test('refuses the service proxy for untrusted destinations', async ({ request }) => {
    // The service proxy authenticates with the caller's Headlamp login, which
    // must not reach an untrusted destination, so it refuses with 403 instead.
    const untrusted = encodeDynamicKubeconfig({
      name: 'hosting-alias-proxy',
      server: 'https://kubernetes.default.svc:443',
    });
    const response = await request.get(
      '/clusters/hosting-alias-proxy/serviceproxy/default/kubernetes?request=%2F',
      { headers: { Authorization: `Bearer ${hostingToken}`, KUBECONFIG: untrusted } }
    );

    expect(response.status()).toBe(403);
    expect(await response.text()).toContain('service proxy is unavailable');
  });
});
