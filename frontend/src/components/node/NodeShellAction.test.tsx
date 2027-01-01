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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as clusterLib from '../../lib/cluster';
import Node from '../../lib/k8s/node';
import Pod from '../../lib/k8s/pod';
import store from '../../redux/stores/store';
import { initialAdminSettingsState, setAdminSettings } from '../../settings/adminSettingsSlice';
import { parseAdminSettings } from '../../settings/parseAdminSettings';
import { TestContext } from '../../test';
import { Activity } from '../activity/Activity';
import { NodeShellAction } from './NodeShellAction';
import { NODE_DETAILED_DATA } from './storyHelper';

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) =>
        (key.split('|')[1] || key).replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
          String(options?.[name] ?? match)
        ),
    }),
  };
});

vi.mock('./NodeShellTerminal', () => ({
  NodeShellTerminal: () => <div data-testid="node-shell-terminal" />,
}));

function makeNode(operatingSystem = 'linux', cluster = 'minikube') {
  return new Node(
    {
      ...NODE_DETAILED_DATA,
      status: {
        ...NODE_DETAILED_DATA.status,
        nodeInfo: {
          ...NODE_DETAILED_DATA.status.nodeInfo!,
          operatingSystem,
        },
      },
    },
    cluster
  );
}

function renderWithQueryClient(item: Node | null) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <TestContext>
        <NodeShellAction item={item} />
      </TestContext>
    </QueryClientProvider>
  );
}

describe('NodeShellAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    act(() => {
      store.dispatch(setAdminSettings(parseAdminSettings({})));
    });
  });

  afterEach(() => {
    localStorage.clear();
    Activity.reset();
    act(() => {
      store.dispatch(setAdminSettings(initialAdminSettingsState));
    });
    vi.restoreAllMocks();
  });

  it('renders nothing when item is null', () => {
    const authSpy = vi.spyOn(Pod, 'getAuthorization');
    const { container } = renderWithQueryClient(null);

    expect(container).toBeEmptyDOMElement();
    expect(authSpy).not.toHaveBeenCalled();
  });

  it('renders nothing when neither the node nor the route has a cluster', () => {
    vi.spyOn(clusterLib, 'getCluster').mockReturnValue(null);
    const authSpy = vi.spyOn(Pod, 'getAuthorization');
    const { container } = renderWithQueryClient(makeNode('linux', ''));

    expect(container).toBeEmptyDOMElement();
    expect(authSpy).not.toHaveBeenCalled();
  });

  it('renders the Debug Node action for an authorized Linux node and launches the shell activity', async () => {
    const authSpy = vi
      .spyOn(Pod, 'getAuthorization')
      .mockResolvedValue({ status: { allowed: true, reason: '' } });
    const launchSpy = vi.spyOn(Activity, 'launch').mockImplementation(() => {});
    const closeSpy = vi.spyOn(Activity, 'close').mockImplementation(() => {});

    const linuxNode = makeNode('linux', 'minikube');
    renderWithQueryClient(linuxNode);

    const button = await screen.findByRole('button', { name: 'Debug Node' });
    expect(button).toBeEnabled();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      { subresource: undefined, namespace: 'default' },
      'minikube'
    );
    expect(authSpy).toHaveBeenCalledWith(
      'get',
      { subresource: 'exec', namespace: 'default' },
      'minikube'
    );

    fireEvent.click(button);

    expect(launchSpy).toHaveBeenCalledTimes(1);
    const launched = launchSpy.mock.calls[0][0];
    expect(launched.id).toBe('node-shell-detailed-node-uid');
    expect(launched.location).toBe('full');
    expect(launched.title).toBe('Shell: node');
    expect(launched.cluster).toBe('minikube');

    const content = launched.content as React.ReactElement<{ item: Node; onClose: () => void }>;
    expect(content.props.item).toBe(linuxNode);
    content.props.onClose();
    expect(closeSpy).toHaveBeenCalledWith('node-shell-detailed-node-uid');
  });

  it('falls back to the active route cluster when item.cluster is empty', async () => {
    const node = makeNode('linux');
    node.cluster = '';
    expect(node.cluster).toBe('');

    vi.spyOn(clusterLib, 'getCluster').mockReturnValue('route-cluster');
    const authSpy = vi
      .spyOn(Pod, 'getAuthorization')
      .mockResolvedValue({ status: { allowed: true, reason: '' } });

    renderWithQueryClient(node);

    expect(await screen.findByRole('button', { name: 'Debug Node' })).toBeEnabled();
    expect(authSpy).toHaveBeenCalledWith(
      'create',
      { subresource: undefined, namespace: 'default' },
      'route-cluster'
    );
  });

  it('renders a disabled button with the node OS message for non-Linux nodes', async () => {
    vi.spyOn(Pod, 'getAuthorization').mockResolvedValue({ status: { allowed: true, reason: '' } });
    const launchSpy = vi.spyOn(Activity, 'launch').mockImplementation(() => {});

    renderWithQueryClient(makeNode('windows', 'minikube'));

    const expectedLabel = 'Debug node is not supported in this OS: windows';
    const wrapper = await screen.findByRole('button', { name: expectedLabel });

    expect(wrapper.tagName).toBe('SPAN');
    expect(wrapper).toHaveAttribute('aria-disabled', 'true');
    expect(wrapper.querySelector('button')).toBeDisabled();

    fireEvent.click(wrapper);
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('hides the action when Pod exec permission is denied', async () => {
    const authSpy = vi.spyOn(Pod, 'getAuthorization').mockImplementation(async (_verb, attrs) => ({
      status: { allowed: attrs?.subresource !== 'exec', reason: '' },
    }));

    renderWithQueryClient(makeNode('linux', 'minikube'));

    await waitFor(() => {
      expect(authSpy).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByRole('button', { name: 'Debug Node' })).not.toBeInTheDocument();
  });
});
