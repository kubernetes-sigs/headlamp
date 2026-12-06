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

import { createTheme, ThemeProvider } from '@mui/material/styles';
import { act, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { RevisionInfo } from '../../../lib/k8s/rollback';
import { TestContext } from '../../../test';
import RevisionHistorySection from './RevisionHistorySection';

const testTheme = createTheme({
  palette: {
    headerStyle: {
      normal: {},
      subsection: {},
      main: {},
      label: {},
    },
  },
} as any);

function renderWithTheme(ui: React.ReactElement) {
  return render(
    <ThemeProvider theme={testTheme}>
      <TestContext>{ui}</TestContext>
    </ThemeProvider>
  );
}

function createResource(options?: {
  uid?: string;
  resourceVersion?: string;
  getRevisionHistory?: () => Promise<RevisionInfo[]>;
}) {
  return {
    metadata: {
      name: 'web-deploy',
      namespace: 'default',
      uid: options?.uid ?? 'uid-1',
      resourceVersion: options?.resourceVersion ?? '1',
    },
    ...(options?.getRevisionHistory ? { getRevisionHistory: options.getRevisionHistory } : {}),
  } as any;
}

describe('RevisionHistorySection', () => {
  it('renders nothing when resource lacks getRevisionHistory', () => {
    const resource = createResource();
    const { container } = renderWithTheme(<RevisionHistorySection resource={resource} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('shows loading state while fetching revision history', () => {
    const resource = createResource({
      getRevisionHistory: () => new Promise(() => {}),
    });

    renderWithTheme(<RevisionHistorySection resource={resource} />);

    expect(screen.getByText('Revision History')).toBeInTheDocument();
    expect(screen.getByText('Loading revision history…')).toBeInTheDocument();
  });

  it('renders revision table with current and previous revisions', async () => {
    const revisions: RevisionInfo[] = [
      {
        revision: 3,
        createdAt: '2026-12-01T10:00:00Z',
        images: ['nginx:1.29', 'sidecar:v2'],
        isCurrent: true,
      },
      {
        revision: 2,
        createdAt: '2026-11-30T10:00:00Z',
        images: ['nginx:1.28'],
        isCurrent: false,
      },
    ];
    const resource = createResource({
      getRevisionHistory: vi.fn().mockResolvedValue(revisions),
    });

    renderWithTheme(<RevisionHistorySection resource={resource} />);

    expect(await screen.findByText('3')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('nginx:1.29')).toBeInTheDocument();
    expect(screen.getByText('sidecar:v2')).toBeInTheDocument();
    expect(screen.getByText('nginx:1.28')).toBeInTheDocument();
    expect(screen.getByText('Current')).toBeInTheDocument();
    expect(screen.getByText('Previous')).toBeInTheDocument();
  });

  it('shows empty state when revision history is empty', async () => {
    const resource = createResource({
      getRevisionHistory: vi.fn().mockResolvedValue([]),
    });

    renderWithTheme(<RevisionHistorySection resource={resource} />);

    expect(await screen.findByText('No revision history available.')).toBeInTheDocument();
  });

  it('shows error message when getRevisionHistory rejects with Error or string', async () => {
    const resourceWithError = createResource({
      getRevisionHistory: vi.fn().mockRejectedValue(new Error('API unavailable')),
    });

    const { rerender } = renderWithTheme(<RevisionHistorySection resource={resourceWithError} />);

    expect(
      await screen.findByText('Failed to load revision history: API unavailable')
    ).toBeInTheDocument();

    const resourceWithStringErr = createResource({
      resourceVersion: '2',
      getRevisionHistory: vi.fn().mockRejectedValue('network timeout'),
    });

    rerender(
      <ThemeProvider theme={testTheme}>
        <TestContext>
          <RevisionHistorySection resource={resourceWithStringErr} />
        </TestContext>
      </ThemeProvider>
    );

    expect(
      await screen.findByText('Failed to load revision history: network timeout')
    ).toBeInTheDocument();
  });

  it('ignores stale responses after resourceVersion changes or unmount', async () => {
    let resolveFirst: (value: RevisionInfo[]) => void = () => {};
    let rejectSecond: (reason?: any) => void = () => {};

    const firstResource = createResource({
      resourceVersion: '1',
      getRevisionHistory: () =>
        new Promise<RevisionInfo[]>(resolve => {
          resolveFirst = resolve;
        }),
    });

    const secondResource = createResource({
      resourceVersion: '2',
      getRevisionHistory: () =>
        new Promise<RevisionInfo[]>((_, reject) => {
          rejectSecond = reject;
        }),
    });

    const { rerender, unmount } = renderWithTheme(
      <RevisionHistorySection resource={firstResource} />
    );

    rerender(
      <ThemeProvider theme={testTheme}>
        <TestContext>
          <RevisionHistorySection resource={secondResource} />
        </TestContext>
      </ThemeProvider>
    );

    // Resolving the superseded request must not overwrite loading state
    await act(async () => {
      resolveFirst([
        { revision: 1, createdAt: '2026-11-01T00:00:00Z', images: ['stale:v1'], isCurrent: true },
      ]);
    });
    expect(screen.queryByText('stale:v1')).not.toBeInTheDocument();
    expect(screen.getByText('Loading revision history…')).toBeInTheDocument();

    // Unmount before second request rejects — must not trigger state updates
    unmount();
    await act(async () => {
      rejectSecond(new Error('late failure'));
    });
  });

  it('ignores stale request rejections while replacement resource remains mounted', async () => {
    let rejectFirst: (reason?: any) => void = () => {};
    let resolveSecond: (value: RevisionInfo[]) => void = () => {};

    const firstResource = createResource({
      resourceVersion: '1',
      getRevisionHistory: () =>
        new Promise<RevisionInfo[]>((_, reject) => {
          rejectFirst = reject;
        }),
    });

    const secondResource = createResource({
      resourceVersion: '2',
      getRevisionHistory: () =>
        new Promise<RevisionInfo[]>(resolve => {
          resolveSecond = resolve;
        }),
    });

    const { rerender } = renderWithTheme(<RevisionHistorySection resource={firstResource} />);

    rerender(
      <ThemeProvider theme={testTheme}>
        <TestContext>
          <RevisionHistorySection resource={secondResource} />
        </TestContext>
      </ThemeProvider>
    );

    // Rejecting the superseded request must not show an error or clear loading
    await act(async () => {
      rejectFirst(new Error('stale rejection'));
    });
    expect(screen.queryByText(/Failed to load revision history/)).not.toBeInTheDocument();
    expect(screen.getByText('Loading revision history…')).toBeInTheDocument();

    // Resolving the active replacement request still renders its history
    await act(async () => {
      resolveSecond([
        { revision: 2, createdAt: '2026-11-02T00:00:00Z', images: ['active:v2'], isCurrent: true },
      ]);
    });
    expect(await screen.findByText('active:v2')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to load revision history/)).not.toBeInTheDocument();
  });
});
