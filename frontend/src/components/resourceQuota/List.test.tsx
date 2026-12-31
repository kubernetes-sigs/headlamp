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

import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import ResourceQuota from '../../lib/k8s/resourceQuota';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { ResourceQuotaRenderer } from './List';

it('keeps CPU chips associated with their resource when memory quotas are removed', async () => {
  const client = new QueryClient();
  const theme = createMuiTheme({ name: 'Light', base: 'light' });
  function view(hard: Record<string, string>) {
    const quota = new ResourceQuota({
      apiVersion: 'v1',
      kind: 'ResourceQuota',
      metadata: { name: 'quota', namespace: 'default', uid: 'quota', creationTimestamp: '' },
      spec: { hard },
    });
    return (
      <TestContext>
        <QueryClientProvider client={client}>
          <ThemeProvider theme={theme}>
            <ResourceQuotaRenderer resourceQuotas={[quota]} errors={null} />
          </ThemeProvider>
        </QueryClientProvider>
      </TestContext>
    );
  }

  const cpu = { 'requests.cpu': '1', 'limits.cpu': '2' };
  const { rerender } = render(view({ 'requests.memory': '1Gi', 'limits.memory': '2Gi', ...cpu }));
  const request = await screen.findByText(/^requests[.]cpu:/);
  const limit = screen.getByText(/^limits[.]cpu:/);
  rerender(view(cpu));
  expect(screen.getByText(/^requests[.]cpu:/)).toBe(request);
  expect(screen.getByText(/^limits[.]cpu:/)).toBe(limit);
});
