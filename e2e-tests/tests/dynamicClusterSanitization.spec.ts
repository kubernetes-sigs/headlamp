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
import { encodeDynamicKubeconfig } from './dynamicClusterSecurityHelpers';

test.describe('dynamic kubeconfig sanitization', () => {
  for (const fixture of [
    {
      name: 'executable authentication',
      options: { exec: { command: '/bin/sh', apiVersion: 'client.authentication.k8s.io/v1beta1' } },
    },
    { name: 'file-backed authentication', options: { tokenFile: '/etc/passwd' } },
  ]) {
    test(`rejects ${fixture.name}`, async ({ request }) => {
      const kubeconfig = encodeDynamicKubeconfig({
        name: 'unsafe',
        server: 'https://10.96.0.1:443',
        ...fixture.options,
      });
      const response = await request.post('/parseKubeConfig', {
        data: { kubeconfigs: [kubeconfig] },
      });

      expect(response.status()).toBe(400);
    });

    test(`rejects ${fixture.name} on a logged-in stateless request`, async ({ request }) => {
      const token = process.env.HEADLAMP_TEST_TOKEN;
      test.skip(!token, 'HEADLAMP_TEST_TOKEN is required');

      const kubeconfig = encodeDynamicKubeconfig({
        name: 'unsafe-request',
        server: 'https://10.96.0.1:443',
        ...fixture.options,
      });
      const response = await request.get('/clusters/unsafe-request/version', {
        headers: { Authorization: `Bearer ${token}`, KUBECONFIG: kubeconfig },
      });

      expect(response.status()).toBe(400);
    });
  }
});
