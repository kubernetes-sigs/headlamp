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
import { act, render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RevisionInfo } from '../../../lib/k8s/rollback';
import { resetAccessibleNamespaces } from '../../../lib/queryClient';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import RevisionHistorySection from './RevisionHistorySection';

function revision(number: number, image: string): RevisionInfo {
  return {
    revision: number,
    createdAt: '2025-01-01T00:00:00Z',
    images: [image],
    isCurrent: true,
  };
}

function makeResource(
  uid: string,
  resourceVersion: string,
  getRevisionHistory?: () => Promise<RevisionInfo[]>
) {
  return {
    cluster: 'test-cluster',
    metadata: { uid, resourceVersion },
    ...(getRevisionHistory ? { getRevisionHistory } : {}),
  } as any;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('RevisionHistorySection', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  function renderSection(resource: any) {
    const view = (item: any) => (
      <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <RevisionHistorySection resource={item} />
          </TestContext>
        </QueryClientProvider>
      </ThemeProvider>
    );
    const result = render(view(resource));
    return { ...result, rerenderWith: (item: any) => result.rerender(view(item)) };
  }

  it('shows the revisions once they load', async () => {
    renderSection(makeResource('uid-1', '1', async () => [revision(1, 'nginx:1')]));

    expect(screen.getByText('Loading revision history…')).toBeInTheDocument();
    expect(await screen.findByText('nginx:1')).toBeInTheDocument();
  });

  it('keeps the table while the history of a newer version loads', async () => {
    const newer = deferred<RevisionInfo[]>();
    const { rerenderWith } = renderSection(
      makeResource('uid-1', '1', async () => [revision(1, 'nginx:1')])
    );
    await screen.findByText('nginx:1');

    rerenderWith(makeResource('uid-1', '2', () => newer.promise));

    expect(screen.queryByText('Loading revision history…')).not.toBeInTheDocument();
    expect(screen.getByText('nginx:1')).toBeInTheDocument();

    newer.resolve([revision(2, 'nginx:2'), revision(1, 'nginx:1')]);
    expect(await screen.findByText('nginx:2')).toBeInTheDocument();
  });

  it('does not show the history of another resource while loading', async () => {
    const other = deferred<RevisionInfo[]>();
    const { rerenderWith } = renderSection(
      makeResource('uid-1', '1', async () => [revision(1, 'nginx:1')])
    );
    await screen.findByText('nginx:1');

    rerenderWith(makeResource('uid-2', '1', () => other.promise));

    expect(screen.getByText('Loading revision history…')).toBeInTheDocument();
    expect(screen.queryByText('nginx:1')).not.toBeInTheDocument();
  });

  it('drops the history when the identity for the cluster changes', async () => {
    const getRevisionHistory = vi
      .fn<() => Promise<RevisionInfo[]>>()
      .mockResolvedValueOnce([revision(1, 'nginx:1')])
      .mockRejectedValue(new Error('forbidden'));
    renderSection(makeResource('uid-1', '1', getRevisionHistory));
    await screen.findByText('nginx:1');

    act(() => resetAccessibleNamespaces('test-cluster'));

    expect(
      await screen.findByText('Failed to load revision history: forbidden')
    ).toBeInTheDocument();
    expect(screen.queryByText('nginx:1')).not.toBeInTheDocument();
  });

  it('shows the error when the history fails to load', async () => {
    renderSection(
      makeResource('uid-1', '1', async () => {
        throw new Error('forbidden');
      })
    );

    expect(
      await screen.findByText('Failed to load revision history: forbidden')
    ).toBeInTheDocument();
  });

  it('renders nothing for a resource without revision history', () => {
    const { container } = renderSection(makeResource('uid-1', '1'));

    expect(container).toBeEmptyDOMElement();
  });
});
