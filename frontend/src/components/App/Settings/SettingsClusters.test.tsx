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
import { configureStore } from '@reduxjs/toolkit';
import { render, screen } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cluster } from '../../../lib/k8s/cluster';
import { getDefaultRoutes, setDefaultRoutes } from '../../../lib/router/getDefaultRoutes';
import { createMuiTheme } from '../../../lib/themes';
import { ConfigState, initialState as configInitialState } from '../../../redux/configSlice';
import reducers from '../../../redux/reducers/reducers';
import { TestContext } from '../../../test';
import { lightTheme } from '../defaultAppThemes';
import SettingsClusters from './SettingsClusters';

const theme = createMuiTheme(lightTheme);

let previousRoutes: ReturnType<typeof getDefaultRoutes>;

beforeAll(() => {
  previousRoutes = { ...getDefaultRoutes() };
  setDefaultRoutes({
    settingsCluster: {
      path: '/settings',
      exact: true,
      name: 'Cluster Settings',
      sidebar: null,
      useClusterURL: true,
      noAuthRequired: true,
      component: () => null,
    },
  });
});

afterAll(() => {
  setDefaultRoutes(previousRoutes);
});

function createSettingsStore(configOverrides: Partial<ConfigState> = {}) {
  return configureStore({
    reducer: reducers,
    preloadedState: {
      config: {
        ...configInitialState,
        ...configOverrides,
      },
    },
    middleware: getDefaultMiddleware =>
      getDefaultMiddleware({
        serializableCheck: false,
        thunk: true,
      }),
  });
}

function renderSettingsClusters(configOverrides: Partial<ConfigState> = {}) {
  const store = createSettingsStore(configOverrides);

  return render(
    <TestContext store={store}>
      <ThemeProvider theme={theme}>
        <SettingsClusters />
      </ThemeProvider>
    </TestContext>
  );
}

describe('SettingsClusters', () => {
  it('renders the section heading and empty state when clusters is null or empty', () => {
    const { rerender } = renderSettingsClusters({
      clusters: null,
      allClusters: null,
    });

    expect(screen.getByText('Cluster Settings')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('No data to be shown.');

    const emptyStore = createSettingsStore({
      clusters: {},
      allClusters: {},
    });

    rerender(
      <TestContext store={emptyStore}>
        <ThemeProvider theme={theme}>
          <SettingsClusters />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('status')).toHaveTextContent('No data to be shown.');
  });

  it('renders cluster links and server URLs for configured clusters', () => {
    const clusters: Record<string, Cluster> = {
      production: {
        name: 'production',
        server: 'https://prod-k8s.example.com:6443',
        auth_type: 'token',
      },
      staging: {
        name: 'staging',
        server: 'https://staging-k8s.example.com:6443',
        auth_type: 'oidc',
      },
    };

    renderSettingsClusters({
      clusters,
      allClusters: clusters,
    });

    expect(screen.getByText('Name')).toBeInTheDocument();
    expect(screen.getByText('Server')).toBeInTheDocument();

    const prodLink = screen.getByRole('link', { name: 'production' });
    expect(prodLink).toHaveAttribute('href', '/settings/cluster?c=production');
    expect(screen.getByText('https://prod-k8s.example.com:6443')).toBeInTheDocument();

    const stagingLink = screen.getByRole('link', { name: 'staging' });
    expect(stagingLink).toHaveAttribute('href', '/settings/cluster?c=staging');
    expect(screen.getByText('https://staging-k8s.example.com:6443')).toBeInTheDocument();
  });

  it('includes both regular and stateless clusters from store configuration', () => {
    renderSettingsClusters({
      allClusters: {
        discovered: {
          name: 'discovered',
          server: 'https://discovered.example.com:6443',
          auth_type: 'token',
        },
      },
      clusters: {
        kubeconfig: {
          name: 'kubeconfig',
          server: 'https://kubeconfig.example.com:6443',
          auth_type: 'token',
        },
      },
      statelessClusters: {
        ephemeral: {
          name: 'ephemeral',
          server: 'https://ephemeral.example.com:6443',
          auth_type: 'token',
        },
      },
    });

    expect(screen.getByRole('link', { name: 'discovered' })).toHaveAttribute(
      'href',
      '/settings/cluster?c=discovered'
    );
    expect(screen.getByRole('link', { name: 'kubeconfig' })).toHaveAttribute(
      'href',
      '/settings/cluster?c=kubeconfig'
    );
    expect(screen.getByRole('link', { name: 'ephemeral' })).toHaveAttribute(
      'href',
      '/settings/cluster?c=ephemeral'
    );
  });
});
