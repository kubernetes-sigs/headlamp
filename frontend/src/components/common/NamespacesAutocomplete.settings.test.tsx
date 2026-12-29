/*
 * Copyright 2025 The Kubernetes Authors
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

import * as __rstestActual0 from '../../lib/k8s/api/v2/fetch' with { rstest: 'importActual' };
import * as __rstestActual1 from '../../lib/k8s/api/v1/hooks' with { rstest: 'importActual' };
import * as __rstestActual2 from '../../lib/k8s' with { rstest: 'importActual' };
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor } from '@testing-library/react';
import { clusterFetch } from '../../lib/k8s/api/v2/fetch';
import { TestContext } from '../../test';
import { NamespacesAutocomplete } from './NamespacesAutocomplete';

rstest.mock('../../lib/k8s', () => ({
  ...(__rstestActual2),
  useCluster: () => 'test',
  useClustersConf: () => ({}),
}));
rstest.mock('../../lib/k8s/api/v1/hooks', () => ({
  ...(__rstestActual1),
  useSelectedClusters: () => ['test'],
  useCluster: () => 'test',
}));
rstest.mock('../../lib/k8s/api/v2/fetch', () => ({
  ...(__rstestActual0),
  clusterFetch: testRunner.fn(async (url: string) => ({
    json: async () => ({ metadata: { name: String(url).split('/').pop() } }),
  })),
}));

// Mirrors e2e-tests/tests/namespaces.spec.ts: with namespaces configured in the
// settings, the filter loads them one by one and never lists all namespaces.
it('loads namespaces configured in the settings individually', async () => {
  localStorage.setItem(
    'cluster_settings.test',
    JSON.stringify({ allowedNamespaces: ['team-a', 'team-b'] })
  );
  render(
    <TestContext>
      <QueryClientProvider client={new QueryClient()}>
        <NamespacesAutocomplete />
      </QueryClientProvider>
    </TestContext>
  );
  await waitFor(() => {
    const urls = testRunner.mocked(clusterFetch).mock.calls.map(c => String(c[0]));
    expect(urls).toEqual(
      expect.arrayContaining(['api/v1/namespaces/team-a', 'api/v1/namespaces/team-b'])
    );
  });
  const urls = testRunner.mocked(clusterFetch).mock.calls.map(c => String(c[0]));
  expect(urls).not.toContain('api/v1/namespaces');
});
