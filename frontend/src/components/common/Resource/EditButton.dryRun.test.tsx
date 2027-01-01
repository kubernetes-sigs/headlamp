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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import yaml from 'js-yaml';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { TestContext } from '../../../test';
import EditButton from './EditButton';

const {
  mockApply,
  mockClusterAction,
  mockDispatchEvent,
  mockGetCluster,
  mockFetchLatestKubeObject,
  mockActivityClose,
  mockActivityLaunch,
  mockActivityUpdate,
  mockOnChangeRef,
  capturedAction,
} = vi.hoisted(() => ({
  mockApply: vi.fn(),
  mockClusterAction: vi.fn((action: () => Promise<void>) => {
    capturedAction.current = action;
    return { type: 'CLUSTER_ACTION' };
  }),
  mockDispatchEvent: vi.fn(),
  mockGetCluster: vi.fn(() => 'cluster-a'),
  mockFetchLatestKubeObject: vi.fn(),
  mockActivityClose: vi.fn(),
  mockActivityLaunch: vi.fn(),
  mockActivityUpdate: vi.fn(),
  mockOnChangeRef: { current: undefined as ((value: string | undefined) => void) | undefined },
  capturedAction: { current: undefined as (() => Promise<void>) | undefined },
}));

vi.mock('../../../lib/cluster', () => ({
  getCluster: mockGetCluster,
}));

vi.mock('../../../lib/k8s/api/v1/apply', () => ({
  apply: mockApply,
}));

vi.mock('../../../redux/clusterActionSlice', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    clusterAction: mockClusterAction,
  };
});

vi.mock('../../../redux/headlampEventSlice', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useEventCallback: () => mockDispatchEvent,
  };
});

vi.mock('../../activity/Activity', () => ({
  Activity: {
    close: (...args: any[]) => mockActivityClose(...args),
    launch: (...args: any[]) => mockActivityLaunch(...args),
    update: (...args: any[]) => mockActivityUpdate(...args),
  },
  useActivity: () => [undefined, vi.fn()],
}));

vi.mock('./AuthVisible', () => ({
  default: ({ children }: any) => <div data-testid="auth-visible">{children}</div>,
}));

vi.mock('./fetchLatestKubeObject', () => ({
  fetchLatestKubeObject: (...args: any[]) => mockFetchLatestKubeObject(...args),
}));

vi.mock('./DocsViewer', () => ({
  default: () => <div data-testid="mock-docs-viewer" />,
}));

vi.mock('@monaco-editor/react', () => ({
  Editor: ({ onChange }: any) => {
    mockOnChangeRef.current = onChange;
    return <div data-testid="mock-monaco-editor" />;
  },
  DiffEditor: () => <div data-testid="mock-diff-editor" />,
}));

function makeItem(cluster = 'cluster-a', resourceVersion = '10') {
  const jsonData = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: 'cm-1',
      namespace: 'default',
      uid: 'uid-cm-1',
      resourceVersion,
    },
    data: { key: 'value' },
  };

  class MockKubeClass extends KubeObject {
    static useGet(): any {
      return [null, null];
    }
  }

  const item = new MockKubeClass(jsonData) as any;
  item.cluster = cluster;
  item.getEditableObject = () => structuredClone(jsonData);
  item.patchUpdate = vi.fn().mockResolvedValue({});
  return item;
}

describe('EditButton Dry Run cluster integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedAction.current = undefined;
    mockOnChangeRef.current = undefined;
    mockGetCluster.mockReturnValue('cluster-a');
    mockApply.mockResolvedValue({});
  });

  it('uses the originating resource cluster for Dry Run after navigating to another cluster', async () => {
    const item = makeItem('cluster-a', '10');
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));

    const launchArg = mockActivityLaunch.mock.calls[0][0];
    render(<TestContext>{launchArg.content}</TestContext>);

    // Simulate navigating to another cluster while the persistent Edit Activity remains open
    mockGetCluster.mockReturnValue('cluster-b');

    const updated = {
      ...item.getEditableObject(),
      data: { key: 'dry-run-updated' },
    };
    act(() => {
      mockOnChangeRef.current?.(yaml.dump(updated));
    });

    fireEvent.click(screen.getByRole('button', { name: /dry run/i }));
    await waitFor(() => expect(capturedAction.current).toBeDefined());

    await act(async () => {
      await capturedAction.current?.();
    });

    expect(mockApply).toHaveBeenCalledTimes(1);
    expect(mockApply).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'ConfigMap',
        metadata: expect.objectContaining({ name: 'cm-1', namespace: 'default' }),
      }),
      'cluster-a',
      { dryRun: true }
    );
  });

  it('keeps normal Save using item.patchUpdate after cluster navigation', async () => {
    const item = makeItem('cluster-a', '10');
    mockFetchLatestKubeObject.mockResolvedValue(item);

    render(
      <TestContext>
        <EditButton item={item} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(mockActivityLaunch).toHaveBeenCalledTimes(1));

    const launchArg = mockActivityLaunch.mock.calls[0][0];
    render(<TestContext>{launchArg.content}</TestContext>);

    mockGetCluster.mockReturnValue('cluster-b');

    const updated = {
      ...item.getEditableObject(),
      data: { key: 'updated' },
    };
    act(() => {
      mockOnChangeRef.current?.(yaml.dump(updated));
    });

    fireEvent.click(screen.getByRole('button', { name: /save & apply/i }));
    await waitFor(() => expect(capturedAction.current).toBeDefined());

    await act(async () => {
      await capturedAction.current?.();
    });

    expect(item.patchUpdate).toHaveBeenCalledTimes(1);
    expect(mockApply).not.toHaveBeenCalled();
  });
});
