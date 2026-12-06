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
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAccessibleNamespaces } from '../../../lib/queryClient';
import AuthVisible from './AuthVisible';

describe('AuthVisible', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          // Keep cached data fresh so a newly mounted observer serves it from the
          // cache instead of refetching. This lets the cluster-isolation test prove
          // real cache reuse rather than in-flight request deduplication.
          staleTime: Infinity,
        },
      },
    });
  });

  it('renders children if authorized', async () => {
    const mockItem = {
      _class: () => ({
        apiName: 'pods',
        apiVersion: 'v1',
      }),
      getName: () => 'test-pod',
      getAuthorization: vi.fn().mockResolvedValue({
        status: {
          allowed: true,
          reason: 'Allowed',
        },
      }),
    };

    const onAuthResult = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={mockItem as any} authVerb="get" onAuthResult={onAuthResult}>
          <div>Authorized Content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(onAuthResult).toHaveBeenCalledWith({
        allowed: true,
        reason: 'Allowed',
      });
    });

    expect(screen.getByText('Authorized Content')).toBeInTheDocument();
  });

  it('reports an unchanged result again after a refetch', async () => {
    const mockItem = {
      _class: () => ({
        apiName: 'pods',
        apiVersion: 'v1',
      }),
      getName: () => 'test-pod',
      // Each request returns a new but identical response, as the API does.
      getAuthorization: vi.fn(async () => ({
        status: {
          allowed: true,
          reason: 'Allowed',
        },
      })),
    };

    const onAuthResult = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={mockItem as any} authVerb="get" onAuthResult={onAuthResult}>
          <div>Authorized Content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => expect(onAuthResult).toHaveBeenCalledTimes(1));

    await queryClient.refetchQueries({ queryKey: ['authVisible'] });

    await waitFor(() => expect(onAuthResult).toHaveBeenCalledTimes(2));
    expect(onAuthResult).toHaveBeenLastCalledWith({ allowed: true, reason: 'Allowed' });
  });

  it('does not render children if not authorized', async () => {
    const mockItem = {
      _class: () => ({
        apiName: 'pods',
        apiVersion: 'v1',
      }),
      getName: () => 'test-pod',
      getAuthorization: vi.fn().mockResolvedValue({
        status: {
          allowed: false,
          reason: 'Forbidden',
        },
      }),
    };

    const onAuthResult = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={mockItem as any} authVerb="get" onAuthResult={onAuthResult}>
          <div>Authorized Content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(onAuthResult).toHaveBeenCalledWith({
        allowed: false,
        reason: 'Forbidden',
      });
    });

    expect(screen.queryByText('Authorized Content')).toBeNull();
  });

  it('isolates authorization results by cluster while sharing them within a cluster', async () => {
    const createMockItem = (cluster: string, allowed: boolean) => ({
      _class: () => ({
        apiName: 'pods',
        apiVersion: 'v1',
      }),
      cluster,
      getName: () => 'test-pod',
      getAuthorization: vi.fn().mockResolvedValue({
        status: {
          allowed,
        },
      }),
    });

    const clusterAItem = createMockItem('cluster-a', true);
    const sameClusterItem = createMockItem('cluster-a', false);
    const clusterBItem = createMockItem('cluster-b', false);

    // Render first cluster-a item and wait for authorization to complete
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={clusterAItem as any} authVerb="get">
          <div>Cluster A content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Cluster A content')).toBeInTheDocument();
    });

    expect(clusterAItem.getAuthorization).toHaveBeenCalledTimes(1);

    // Render equivalent cluster-a item - should reuse cached result
    rerender(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={clusterAItem as any} authVerb="get">
          <div>Cluster A content</div>
        </AuthVisible>
        <AuthVisible item={sameClusterItem as any} authVerb="get">
          <div>Same cluster content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Same cluster content')).toBeInTheDocument();
    });

    expect(clusterAItem.getAuthorization).toHaveBeenCalledTimes(1);
    expect(sameClusterItem.getAuthorization).not.toHaveBeenCalled();

    // Render cluster-b item - should make new authorization request
    rerender(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={clusterAItem as any} authVerb="get">
          <div>Cluster A content</div>
        </AuthVisible>
        <AuthVisible item={sameClusterItem as any} authVerb="get">
          <div>Same cluster content</div>
        </AuthVisible>
        <AuthVisible item={clusterBItem as any} authVerb="get">
          <div>Cluster B content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.queryByText('Cluster B content')).toBeNull();
    });

    expect(clusterAItem.getAuthorization).toHaveBeenCalledTimes(1);
    expect(sameClusterItem.getAuthorization).not.toHaveBeenCalled();
    expect(clusterBItem.getAuthorization).toHaveBeenCalledTimes(1);
  });

  it('isolates authorization results by the item namespace', async () => {
    const createMockItem = (namespace: string, allowed: boolean) => ({
      _class: () => ({
        apiName: 'configmaps',
        apiVersion: 'v1',
      }),
      cluster: 'cluster-a',
      getName: () => 'kube-root-ca.crt',
      getNamespace: () => namespace,
      getAuthorization: vi.fn().mockResolvedValue({
        status: {
          allowed,
        },
      }),
    });

    const teamAItem = createMockItem('team-a', true);
    const teamBItem = createMockItem('team-b', false);

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={teamAItem as any} authVerb="update">
          <div>Edit</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Edit')).toBeInTheDocument();
    });

    // Same kind and name in another namespace must not reuse team-a's result
    rerender(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={teamBItem as any} authVerb="update">
          <div>Edit</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(teamBItem.getAuthorization).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.queryByText('Edit')).toBeNull();
    });

    expect(teamAItem.getAuthorization).toHaveBeenCalledTimes(1);
  });

  it('checks the given cluster instead of the item one', async () => {
    const mockItem = {
      _class: () => ({ apiName: 'deviceclasses', apiVersion: 'resource.k8s.io/v1' }),
      cluster: 'legacy',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true, reason: '' } }),
    };

    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={mockItem as any} authVerb="create" cluster="dra">
          <div>Create</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByText('Create')).toBeInTheDocument());
    expect(mockItem.getAuthorization).toHaveBeenCalledWith(
      'create',
      { subresource: undefined, namespace: undefined },
      'dra'
    );
  });

  it('clears cached authorization after the provider is unmounted', async () => {
    const oldItem = {
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      cluster: 'cluster-a',
      getName: () => 'test-pod',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
    };
    const first = render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={oldItem as any} authVerb="get">
          <div>Old identity content</div>
        </AuthVisible>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByText('Old identity content')).toBeInTheDocument());
    first.unmount();

    resetAccessibleNamespaces('cluster-a');

    const newItem = {
      ...oldItem,
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: false } }),
    };
    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={newItem as any} authVerb="get">
          <div>New identity content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    await waitFor(() => expect(newItem.getAuthorization).toHaveBeenCalledOnce());
    expect(screen.queryByText('New identity content')).toBeNull();
  });

  it.each(['pending', 'failed'])(
    'revokes callback permissions while the replacement authorization is %s',
    async outcome => {
      let resolveNext!: (value: any) => void;
      let rejectNext!: (reason: unknown) => void;
      const nextAuthorization = new Promise((resolve, reject) => {
        resolveNext = resolve;
        rejectNext = reject;
      });
      const item = {
        _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
        cluster: 'cluster-a',
        getName: () => 'test-pod',
        getAuthorization: vi
          .fn()
          .mockResolvedValueOnce({ status: { allowed: true, reason: 'Allowed' } })
          .mockReturnValueOnce(nextAuthorization),
      };
      const onAuthResult = vi.fn();
      const onError = vi.fn();
      render(
        <QueryClientProvider client={queryClient}>
          <AuthVisible
            item={item as any}
            authVerb="delete"
            onAuthResult={onAuthResult}
            onError={onError}
          >
            <div>Delete</div>
          </AuthVisible>
        </QueryClientProvider>
      );
      await waitFor(() =>
        expect(onAuthResult).toHaveBeenLastCalledWith({ allowed: true, reason: 'Allowed' })
      );

      resetAccessibleNamespaces('cluster-a');

      await waitFor(() =>
        expect(onAuthResult).toHaveBeenLastCalledWith({ allowed: false, reason: '' })
      );
      expect(screen.queryByText('Delete')).toBeNull();
      if (outcome === 'failed') {
        rejectNext(new Error('Forbidden'));
        await waitFor(() => expect(onError).toHaveBeenCalled());
        await waitFor(() =>
          expect(onAuthResult).toHaveBeenLastCalledWith({ allowed: false, reason: '' })
        );
      } else {
        resolveNext({ status: { allowed: false, reason: 'Denied' } });
      }
    }
  );

  it('ignores a cancelled authorization rejection after replacement succeeds', async () => {
    let rejectOld!: (reason: unknown) => void;
    const oldAuthorization = new Promise((_resolve, reject) => {
      rejectOld = reject;
    });
    const item = {
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      cluster: 'cluster-a',
      getName: () => 'test-pod',
      getAuthorization: vi
        .fn()
        .mockResolvedValueOnce({ status: { allowed: true } })
        .mockReturnValueOnce(oldAuthorization)
        .mockResolvedValueOnce({ status: { allowed: true, reason: 'Replacement allowed' } }),
    };
    const onError = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={item as any} authVerb="update" onError={onError}>
          <div>Edit after replacement</div>
        </AuthVisible>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByText('Edit after replacement')).toBeInTheDocument());
    void queryClient.refetchQueries({ queryKey: ['authVisible'] });
    await waitFor(() => expect(item.getAuthorization).toHaveBeenCalledTimes(2));

    resetAccessibleNamespaces('cluster-a');
    await waitFor(() => expect(item.getAuthorization).toHaveBeenCalledTimes(3));
    rejectOld(new Error('Cancelled old authorization'));
    await waitFor(() => expect(screen.getByText('Edit after replacement')).toBeInTheDocument());
    expect(onError).not.toHaveBeenCalled();
  });

  it('warns and returns null if authVerb is invalid', () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mockItem = {
      _class: () => ({
        apiName: 'pods',
        apiVersion: 'v1',
      }),
      getName: () => 'test-pod',
    };

    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={mockItem as any} authVerb="invalid-verb">
          <div>Authorized Content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Invalid authVerb provided: "invalid-verb"')
    );
    expect(screen.queryByText('Authorized Content')).toBeNull();
    consoleWarnSpy.mockRestore();
  });

  it('does not crash if item is null', () => {
    render(
      <QueryClientProvider client={queryClient}>
        <AuthVisible item={null} authVerb="get">
          <div>Authorized Content</div>
        </AuthVisible>
      </QueryClientProvider>
    );

    expect(screen.queryByText('Authorized Content')).toBeNull();
  });
});
