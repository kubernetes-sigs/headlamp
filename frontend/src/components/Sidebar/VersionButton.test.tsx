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
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getVersion, useCluster } from '../../lib/k8s';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import VersionButton from './VersionButton';

vi.mock('../../lib/k8s', async () => {
  const actual = await vi.importActual<typeof import('../../lib/k8s')>('../../lib/k8s');
  return {
    ...actual,
    getVersion: vi.fn(),
    useCluster: vi.fn(),
  };
});

const theme = createMuiTheme({ name: 'light', base: 'light' });

function renderVersionButton() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <QueryClientProvider client={queryClient}>
          <VersionButton />
        </QueryClientProvider>
      </ThemeProvider>
    </TestContext>
  );
}

describe('VersionButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not fetch cluster version when no cluster is active', () => {
    vi.mocked(useCluster).mockReturnValue(null);

    renderVersionButton();

    expect(getVersion).not.toHaveBeenCalled();
  });

  it('fetches cluster version when a cluster is active', async () => {
    vi.mocked(useCluster).mockReturnValue('minikube');
    vi.mocked(getVersion).mockResolvedValue({
      gitVersion: 'v1.32.0',
      platform: 'linux/amd64',
    });

    renderVersionButton();

    await waitFor(() => {
      expect(getVersion).toHaveBeenCalledWith('minikube');
    });
    expect(await screen.findByText('v1.32.0')).toBeInTheDocument();
  });
});
