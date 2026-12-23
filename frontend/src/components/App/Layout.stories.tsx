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

import { configureStore } from '@reduxjs/toolkit';
import { Meta, StoryFn } from '@storybook/react';
import { delay, http, HttpResponse } from 'msw';
import { ReactNode, useLayoutEffect, useMemo } from 'react';
import { expect, within } from 'storybook/test';
import { pluginsLoaded } from '../../plugin/pluginsSlice';
import { setConfig } from '../../redux/configSlice';
import reducers from '../../redux/reducers/reducers';
import globalStore from '../../redux/stores/store';
import { API_BASE, TestContext } from '../../test';
import Layout from './Layout';
import { applyBackendThemeConfig } from './themeSlice';

function clusterConfigs(clusters: string[]) {
  return Object.fromEntries(
    clusters.map(cluster => [
      cluster,
      { name: cluster, auth_type: '', meta_data: { namespace: 'default' } },
    ])
  );
}

function createLayoutStore(themeConfigReady = true, clusters: string[] = []) {
  const store = configureStore({ reducer: reducers });
  store.dispatch(pluginsLoaded());
  store.dispatch(setConfig({ clusters: clusterConfigs(clusters) }));
  if (themeConfigReady) {
    store.dispatch(applyBackendThemeConfig({}));
  }
  return store;
}

function ClusterRouteContext({ cluster, children }: { cluster: string; children: ReactNode }) {
  const fixture = useMemo(() => {
    const previousClusters = globalStore.getState().config.clusters;
    const selectedClusters = cluster.split('+');
    const clusters = clusterConfigs(selectedClusters);
    globalStore.dispatch(setConfig({ clusters }));
    return { store: createLayoutStore(true, selectedClusters), previousClusters };
  }, [cluster]);
  useLayoutEffect(() => {
    const previousURL = window.location.href;
    const previousState = window.history.state;
    window.history.replaceState({}, '', `/c/${cluster}/pods`);
    return () => {
      globalStore.dispatch(setConfig({ clusters: fixture.previousClusters }));
      window.history.replaceState(previousState, '', previousURL);
    };
  }, [cluster, fixture]);
  return (
    <TestContext store={fixture.store} routerMap={{ cluster, resource: 'pods' }} urlPrefix="/c">
      {children}
    </TestContext>
  );
}

const clusterRequestHandlers = [
  http.get(`${API_BASE}/clusters/:cluster/*`, () =>
    HttpResponse.json({ kind: 'List', items: [], metadata: { resourceVersion: '1' } })
  ),
  http.post(`${API_BASE}/clusters/:cluster/*`, () => HttpResponse.json({ status: {} })),
];

const browserClusterRequestHandlers = [
  http.get('http://127.0.0.1:8000/clusters/:cluster/version', () =>
    HttpResponse.json({
      major: '1',
      minor: '28',
      gitVersion: 'v1.28.0',
    })
  ),
  http.get('http://127.0.0.1:8000/clusters/:cluster/*', () =>
    HttpResponse.json({ kind: 'List', items: [], metadata: { resourceVersion: '1' } })
  ),
  http.post('http://127.0.0.1:8000/clusters/:cluster/*', () => HttpResponse.json({ status: {} })),
  http.get('http://127.0.0.1:8000/config', () =>
    HttpResponse.json({
      clusters: [{ name: 'minikube', meta_data: { namespace: 'default' } }],
    })
  ),
];

const layoutRequestHandlers = [
  http.get(`${API_BASE}/config`, () =>
    HttpResponse.json({
      clusters: [
        {
          name: 'minikube',
          meta_data: { namespace: 'default' },
        },
        {
          name: 'production',
          meta_data: { namespace: 'default' },
        },
      ],
    })
  ),
  http.get(`${API_BASE}/plugins`, () => HttpResponse.json([])),
  http.get(`${API_BASE}/version`, () =>
    HttpResponse.json({
      major: '1',
      minor: '28',
      gitVersion: 'v1.28.0',
    })
  ),
  http.get(`${API_BASE}/*/api/v1/events`, () =>
    HttpResponse.json({
      kind: 'EventList',
      items: [],
      metadata: { resourceVersion: '1' },
    })
  ),
  http.get(`${API_BASE}/*/api/v1/namespaces`, () =>
    HttpResponse.json({
      kind: 'NamespaceList',
      metadata: { resourceVersion: '1' },
      items: [
        {
          metadata: { name: 'default', uid: '1' },
          spec: {},
          status: { phase: 'Active' },
        },
      ],
    })
  ),
  http.get(`${API_BASE}/apis/apiextensions.k8s.io/v1/customresourcedefinitions`, () =>
    HttpResponse.json({
      kind: 'List',
      items: [],
      metadata: {},
    })
  ),
  http.get(`${API_BASE}/apis/apiextensions.k8s.io/v1beta1/customresourcedefinitions`, () =>
    HttpResponse.json({
      kind: 'List',
      items: [],
      metadata: {},
    })
  ),
  ...clusterRequestHandlers,
];

export default {
  title: 'App/Layout',
  component: Layout,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'The main layout component for Headlamp. It includes the top bar, sidebar, main content area, and handles cluster configuration and routing. This is the primary layout wrapper for the application.',
      },
    },
    msw: {
      handlers: layoutRequestHandlers,
    },
  },
  decorators: [
    Story => (
      <TestContext store={createLayoutStore()}>
        <Story />
      </TestContext>
    ),
  ],
} as Meta<typeof Layout>;

const Template: StoryFn = () => <Layout />;

export const Default = Template.bind({});
Default.parameters = {
  docs: {
    description: {
      story: 'The default layout with sidebar, topbar, and main content area.',
    },
  },
};

export const WithClusterRoute = Template.bind({});
WithClusterRoute.decorators = [
  Story => (
    <ClusterRouteContext cluster="minikube">
      <Story />
    </ClusterRouteContext>
  ),
];
WithClusterRoute.parameters = {
  msw: {
    handlers: [...browserClusterRequestHandlers, ...layoutRequestHandlers],
  },
  docs: {
    description: {
      story: 'Layout when viewing a specific cluster route (e.g., /c/minikube/pods).',
    },
  },
};

export const LoadingState = Template.bind({});
LoadingState.decorators = [
  Story => (
    <TestContext store={createLayoutStore(false)}>
      <Story />
    </TestContext>
  ),
];
LoadingState.play = async ({ canvasElement }) => {
  const loader = within(canvasElement).getByRole('progressbar', { name: 'Loading' });
  await expect(loader).toHaveClass('MuiCircularProgress-colorInherit');
};
LoadingState.parameters = {
  docs: {
    description: {
      story: 'Layout showing loading state while fetching cluster configuration.',
    },
  },
  storyshots: {
    disable: true,
  },
  msw: {
    handlers: [
      // Delay config response to show loading for 5 seconds
      http.get(`${API_BASE}/config`, async () => {
        await delay(5000);
        return HttpResponse.json({
          clusters: [
            {
              name: 'minikube',
              meta_data: { namespace: 'default' },
            },
          ],
        });
      }),
      http.get(`${API_BASE}/plugins`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/apis/apiextensions.k8s.io/v1/customresourcedefinitions`, () =>
        HttpResponse.json({
          kind: 'List',
          items: [],
          metadata: {},
        })
      ),
      http.get(`${API_BASE}/apis/apiextensions.k8s.io/v1beta1/customresourcedefinitions`, () =>
        HttpResponse.json({
          kind: 'List',
          items: [],
          metadata: {},
        })
      ),
    ],
  },
};

export const MultiCluster = Template.bind({});
MultiCluster.decorators = [
  Story => (
    <ClusterRouteContext cluster="minikube+production">
      <Story />
    </ClusterRouteContext>
  ),
];
MultiCluster.parameters = {
  docs: {
    description: {
      story: 'Layout when viewing multiple clusters simultaneously.',
    },
  },
  msw: {
    handlers: [
      ...clusterRequestHandlers,
      http.get(`${API_BASE}/config`, () =>
        HttpResponse.json({
          clusters: [
            {
              name: 'minikube',
              meta_data: { namespace: 'default' },
            },
            {
              name: 'production',
              meta_data: { namespace: 'default' },
            },
            {
              name: 'staging',
              meta_data: { namespace: 'default' },
            },
          ],
        })
      ),
      http.get(`${API_BASE}/plugins`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/apis/apiextensions.k8s.io/v1/customresourcedefinitions`, () =>
        HttpResponse.json({
          kind: 'List',
          items: [],
          metadata: {},
        })
      ),
      http.get(`${API_BASE}/apis/apiextensions.k8s.io/v1beta1/customresourcedefinitions`, () =>
        HttpResponse.json({
          kind: 'List',
          items: [],
          metadata: {},
        })
      ),
    ],
  },
};
