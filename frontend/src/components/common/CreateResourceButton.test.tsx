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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Activity } from '../activity/Activity';
import { CreateResourceButton } from './CreateResourceButton';

const { authVisibleProps, editorDialogProps } = vi.hoisted(() => ({
  authVisibleProps: vi.fn(),
  editorDialogProps: vi.fn(),
}));

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, vars?: { name?: string }) =>
        vars?.name ? key.replace('{{ name }}', vars.name) : key,
    }),
  };
});

vi.mock('../../lib/k8s', () => ({
  useSelectedClusters: () => ['legacy', 'dra'],
}));

vi.mock('../activity/Activity', () => ({
  Activity: { launch: vi.fn(), close: vi.fn() },
}));

vi.mock('../common/Resource', () => ({
  AuthVisible: (props: any) => {
    authVisibleProps(props);
    return props.children;
  },
  EditorDialog: (props: any) => {
    editorDialogProps(props);
    return null;
  },
}));

vi.mock('./Resource/CreateButton', () => ({
  parseEditorObject: vi.fn(),
  RESOURCE_DEFINITIONS: {},
}));

const resourceClass = {
  kind: 'DeviceClass',
  apiName: 'deviceclasses',
  getBaseObject: () => ({ kind: 'DeviceClass' }),
} as any;

const podClass = {
  kind: 'Pod',
  apiName: 'pods',
  apiVersion: 'v1',
  getBaseObject: () => ({}),
} as any;

function launchCreate(cluster?: string) {
  render(<CreateResourceButton resourceClass={resourceClass} cluster={cluster} />);
  fireEvent.click(screen.getByRole('button'));
  const activity = vi.mocked(Activity.launch).mock.calls[0][0];
  render(<>{activity.content}</>);
  return activity;
}

describe('CreateResourceButton', () => {
  beforeEach(() => {
    vi.mocked(Activity.launch).mockReset();
    authVisibleProps.mockReset();
    editorDialogProps.mockReset();
  });

  it('creates in the first selected cluster by default', () => {
    const activity = launchCreate();

    expect(activity.cluster).toBe('legacy');
    expect(authVisibleProps.mock.calls[0][0].cluster).toBeUndefined();
    expect(editorDialogProps.mock.calls[0][0].cluster).toBeUndefined();
  });

  it('checks and creates in the given cluster', () => {
    const activity = launchCreate('dra');

    expect(activity.cluster).toBe('dra');
    expect(authVisibleProps.mock.calls[0][0].cluster).toBe('dra');
    expect(editorDialogProps.mock.calls[0][0].cluster).toBe('dra');
  });
});

describe('CreateResourceButton variants', () => {
  beforeEach(() => {
    vi.mocked(Activity.launch).mockReset();
    authVisibleProps.mockReset();
    editorDialogProps.mockReset();
  });

  it('labeled variant shows visible "Create Pod" text and launches the create activity on click', () => {
    render(<CreateResourceButton resourceClass={podClass} variant="labeled" />);
    const button = screen.getByRole('button', { name: /Create Pod/i });
    // User can see the label; the icon variant would only expose it via aria-label.
    expect(button).toHaveTextContent(/Create Pod/i);
    fireEvent.click(button);
    expect(Activity.launch).toHaveBeenCalledTimes(1);
  });

  it('icon variant (default) exposes its label via accessible name, not visible text', () => {
    render(<CreateResourceButton resourceClass={podClass} />);
    const button = screen.getByRole('button', { name: /Create Pod/i });
    // Icon variant shows an icon only; the "Create Pod" name comes from
    // ActionButton's tooltip/aria-label, not from visible children text.
    expect(button).not.toHaveTextContent(/Create Pod/i);
    fireEvent.click(button);
    expect(Activity.launch).toHaveBeenCalledTimes(1);
  });
});

describe('CreateResourceButton namespace-scoped auth', () => {
  beforeEach(() => {
    vi.mocked(Activity.launch).mockReset();
    authVisibleProps.mockReset();
    editorDialogProps.mockReset();
  });

  it('passes a single namespace to AuthVisible for a namespaced resource', () => {
    const namespacedClass = {
      kind: 'Role',
      apiName: 'roles',
      apiVersion: 'rbac.authorization.k8s.io/v1',
      isNamespaced: true,
      getBaseObject: () => ({}),
    } as any;

    render(
      <CreateResourceButton
        resourceClass={namespacedClass}
        cluster="dra"
        namespaces={['team-a', 'team-a']}
      />
    );

    expect(authVisibleProps).toHaveBeenCalledTimes(1);
    expect(authVisibleProps.mock.calls[0][0].namespace).toBe('team-a');
    expect(authVisibleProps.mock.calls[0][0].cluster).toBe('dra');
  });

  it('omits namespace from AuthVisible for a cluster-scoped resource', () => {
    const clusterScopedClass = {
      kind: 'ClusterRole',
      apiName: 'clusterroles',
      apiVersion: 'rbac.authorization.k8s.io/v1',
      isNamespaced: false,
      getBaseObject: () => ({}),
    } as any;

    render(
      <CreateResourceButton
        resourceClass={clusterScopedClass}
        cluster="dra"
        namespaces={['team-a']}
      />
    );

    expect(authVisibleProps).toHaveBeenCalledTimes(1);
    expect(authVisibleProps.mock.calls[0][0].namespace).toBeUndefined();
  });

  it('shows the button when creation is allowed in any of multiple namespaces', async () => {
    const getAuthorization = vi.fn((_verb: string, attrs?: { namespace?: string }) => {
      if (attrs?.namespace === 'team-a') {
        return Promise.reject(new Error('forbidden'));
      }
      return Promise.resolve({
        status: { allowed: attrs?.namespace === 'team-b' },
      });
    });
    const namespacedClass = {
      kind: 'Role',
      apiName: 'roles',
      apiVersion: 'rbac.authorization.k8s.io/v1',
      isNamespaced: true,
      getAuthorization,
      getBaseObject: () => ({}),
    } as any;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <CreateResourceButton
          resourceClass={namespacedClass}
          cluster="dra"
          namespaces={['team-a', 'team-b']}
        />
      </QueryClientProvider>
    );

    expect(await screen.findByRole('button', { name: /Create Role/i })).toBeInTheDocument();
    expect(getAuthorization).toHaveBeenCalledWith('create', { namespace: 'team-a' }, 'dra');
    expect(getAuthorization).toHaveBeenCalledWith('create', { namespace: 'team-b' }, 'dra');
    expect(authVisibleProps).not.toHaveBeenCalled();

    queryClient.clear();
  });

  it('hides the button when creation is denied in all namespaces', async () => {
    const getAuthorization = vi.fn().mockResolvedValue({ status: { allowed: false } });
    const namespacedClass = {
      kind: 'Role',
      apiName: 'roles',
      apiVersion: 'rbac.authorization.k8s.io/v1',
      isNamespaced: true,
      getAuthorization,
      getBaseObject: () => ({}),
    } as any;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <CreateResourceButton
          resourceClass={namespacedClass}
          cluster="dra"
          namespaces={['team-a', 'team-b']}
        />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(getAuthorization).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByRole('button', { name: /Create Role/i })).not.toBeInTheDocument();

    queryClient.clear();
  });
});
