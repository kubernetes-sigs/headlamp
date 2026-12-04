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

import '../../lib/router';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clusterFetch } from '../../lib/k8s/api/v2/fetch';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import BindingDetails from './BindingDetails';
import { ROLE_BINDING_DUMMY_DATA } from './storyHelper';

// Record the cluster each subject link is opened in, without the router or drawer.
vi.mock('../common/Link', () => ({
  default: (props: any) => (
    <a
      href={`/${props.routeName}/${props.params.namespace}/${props.params.name}`}
      data-active-cluster={props.activeCluster}
    >
      {props.children}
    </a>
  ),
}));

vi.mock('../../lib/k8s/api/v2/fetch', () => ({ clusterFetch: vi.fn() }));
vi.mock('../../lib/k8s/api/v2/multiplexer', () => ({
  useWebSocket: vi.fn(),
  WebSocketManager: { subscribe: vi.fn().mockResolvedValue(() => {}) },
}));
vi.mock('../../lib/k8s/api/v2/webSocket', () => ({
  useWebSockets: vi.fn(),
  BASE_WS_URL: 'http://localhost:3000',
}));

const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue({
  ok: false,
  status: 403,
  json: async () => ({ status: { allowed: false } }),
} as Response);

afterEach(() => {
  vi.clearAllMocks();
  fetchSpy.mockClear();
});

function renderDetails(cluster: string) {
  vi.mocked(clusterFetch).mockImplementation(async (url: string | URL) => {
    const isEvents = String(url).includes('/events');
    return {
      json: async () =>
        isEvents ? { kind: 'EventList', items: [], metadata: {} } : ROLE_BINDING_DUMMY_DATA[0],
    } as Response;
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
        <TestContext>
          <BindingDetails name="read-pods" namespace="default" cluster={cluster} />
        </TestContext>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

describe('RoleBindingDetails', () => {
  it("links a ServiceAccount subject to the binding's own cluster", async () => {
    // Regression test for https://github.com/kubernetes-sigs/headlamp/issues/8765:
    // the ServiceAccount subject link used to omit activeCluster, so it opened in
    // whichever cluster happened to be selected instead of the binding's own.
    renderDetails('minikube');

    const links = await screen.findAllByRole('link', { name: 'default' });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toHaveAttribute('data-active-cluster', 'minikube');
    }
  });
});
