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
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SnackbarProvider } from 'notistack';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../lib/themes';
import { setClusterUseToken } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import Home from '../App/Home';
import AuthChooser from '.';

const { clusters, testAuthMock } = vi.hoisted(() => ({
  clusters: {} as { [name: string]: any },
  testAuthMock: vi.fn(),
}));

// setClusterUseToken caches the probe result on the connection in the store. These tests
// drive AuthChooser with a standalone clusters map (see the useClustersConf mock), so mirror
// the cached choice onto it here and forward everything else to the real store.
const mockDispatch = vi.fn((action: any) => {
  if (action?.type === setClusterUseToken.type) {
    const { cluster, useToken } = action.payload;
    if (clusters[cluster.name]) {
      clusters[cluster.name].useToken = useToken;
    }
  }
  return store.dispatch(action);
});

vi.mock('react-redux', async importOriginal => {
  const actual = await importOriginal<typeof import('react-redux')>();
  return {
    ...actual,
    useDispatch: Object.assign(() => mockDispatch, {
      withTypes: () => () => mockDispatch,
    }),
  };
});

vi.mock('../../lib/k8s', () => ({
  useClustersConf: () => clusters,
  useClustersVersion: () => [{}, {}],
}));

vi.mock('../../lib/k8s/event', () => ({
  default: class Event {},
  useEventWarningList: () => ({}),
}));

vi.mock('../App/Home/ClusterTable', () => ({
  default: () => <div data-testid="home" />,
}));
vi.mock('../App/Home/RecentClusters', () => ({ default: () => null }));
vi.mock('../project/ProjectList', () => ({ default: () => null }));
vi.mock('../common/SectionBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

// getCluster() reads the browser URL rather than the router, which MemoryRouter
// does not touch.
vi.mock('../../lib/cluster', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/cluster')>()),
  getCluster: () => 'main',
}));

vi.mock('../../lib/k8s/api/v1/clusterApi', () => ({
  testAuth: testAuthMock,
}));

function LocationDisplay() {
  const location = useLocation();
  return (
    <div
      data-testid="location"
      data-pathname={location.pathname}
      data-from-auth-chooser={String(
        !!(location.state as { fromAuthChooser?: boolean } | undefined)?.fromAuthChooser
      )}
    />
  );
}

function failAuthWith(status: number, statusText: string) {
  testAuthMock.mockRejectedValue(Object.assign(new Error(statusText), { status }));
}

function renderAuthChooser() {
  render(
    <ThemeProvider theme={createMuiTheme({ name: 'light', base: 'light' })}>
      <Provider store={store}>
        <SnackbarProvider>
          <MemoryRouter initialEntries={['/c/main']}>
            <Route path="/c/:cluster">
              <AuthChooser />
            </Route>
            <Route exact path="/">
              <Home />
            </Route>
            <LocationDisplay />
          </MemoryRouter>
        </SnackbarProvider>
      </Provider>
    </ThemeProvider>
  );
}

async function renderFailedAuthChooser() {
  failAuthWith(502, 'Bad Gateway');
  renderAuthChooser();

  // The back button only appears once the auth check has settled.
  await waitFor(() => expect(screen.getByRole('button', { name: /back/i })).toBeVisible());
}

describe('AuthChooser', () => {
  beforeEach(() => {
    testAuthMock.mockReset();
    for (const name of Object.keys(clusters)) {
      delete clusters[name];
    }
  });

  it('leaves for the chooser rather than going back into the failing cluster', async () => {
    clusters.main = { name: 'main', auth_type: '' };
    clusters.other = { name: 'other', auth_type: '' };

    await renderFailedAuthChooser();
    fireEvent.click(screen.getByRole('button', { name: /back/i }));

    // goBack() used to leave us on the cluster page, which re-runs the auth check
    // and lands straight back here.
    expect(screen.getByTestId('location').dataset.pathname).toBe('/');
  });

  it('keeps a lone cluster on the chooser after leaving failed auth', async () => {
    clusters.main = { name: 'main', auth_type: '' };

    await renderFailedAuthChooser();
    fireEvent.click(screen.getByRole('button', { name: /back/i }));

    const location = screen.getByTestId('location');
    expect(location.dataset.pathname).toBe('/');
    expect(location.dataset.fromAuthChooser).toBe('true');
    expect(screen.getByTestId('home')).toBeVisible();
  });

  describe('authentication probe', () => {
    beforeEach(() => {
      clusters.main = { name: 'main', auth_type: '' };
    });

    it.each([
      [401, 'Unauthorized'],
      [403, 'Forbidden'],
    ])('asks for a token when the cluster returns %s', async (status, statusText) => {
      failAuthWith(status, statusText);
      renderAuthChooser();

      await waitFor(() => expect(clusters.main.useToken).toBe(true));
      expect(
        screen.queryByText(/Failed to get authentication information/)
      ).not.toBeInTheDocument();
    });

    it('shows the error when the backend cannot find the cluster', async () => {
      failAuthWith(404, 'Not Found');
      renderAuthChooser();

      expect(
        await screen.findByText(/Failed to get authentication information/)
      ).toBeInTheDocument();
      expect(clusters.main.useToken).toBeUndefined();
    });

    it('does not cache a token requirement when the cluster is unreachable', async () => {
      failAuthWith(502, 'Bad Gateway');
      renderAuthChooser();

      expect(await screen.findByText(/Failed to connect/)).toBeInTheDocument();
      expect(clusters.main.useToken).toBeUndefined();
    });

    it('goes straight through when the auth test succeeds', async () => {
      testAuthMock.mockResolvedValue({});
      renderAuthChooser();

      await waitFor(() => expect(clusters.main.useToken).toBe(false));
    });
  });
});
