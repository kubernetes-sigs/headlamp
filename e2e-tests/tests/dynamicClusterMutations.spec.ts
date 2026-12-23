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

test.describe('shared cluster mutations', () => {
  test('in-cluster config does not advertise global kubeconfig writes', async ({ request }) => {
    const response = await request.get('/config');
    expect(response.status()).toBe(200);
    expect((await response.json()).allowKubeconfigChanges).toBe(false);
  });

  for (const mutation of [
    { method: 'POST' as const, path: '/cluster', data: {} },
    { method: 'DELETE' as const, path: '/cluster/test?removeKubeConfig=true' },
    {
      method: 'PUT' as const,
      path: '/cluster/test',
      data: { source: 'kubeconfig', newClusterName: 'renamed' },
    },
    { method: 'PUT' as const, path: '/cluster/test/tags', data: { tags: { env: 'e2e' } } },
  ]) {
    test(`${mutation.method} ${mutation.path} is forbidden`, async ({ request }) => {
      const response = await request.fetch(mutation.path, {
        method: mutation.method,
        data: mutation.data,
      });
      expect(response.status()).toBe(403);
    });
  }
});
