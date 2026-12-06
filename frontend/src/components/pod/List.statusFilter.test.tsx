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

/**
 * Renders the pod list through the real ResourceTable and material-react-table to verify
 * that the Status multi-select filter shows human-readable options, filters rows accurately,
 * and preserves an active selection when a watch update removes the last matching pod.
 */

import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import Pod from '../../lib/k8s/pod';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { PodListRenderer } from './List';

const theme = createMuiTheme({ base: 'light', name: 'light' });
const queryClient = new QueryClient();

function makePod(
  name: string,
  {
    phase = 'Running',
    ready = 'True',
    oomKilled = false,
  }: { phase?: string; ready?: string; oomKilled?: boolean } = {}
) {
  return new Pod(
    {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name,
        namespace: 'default',
        uid: `${name}-uid`,
        creationTimestamp: '2025-01-01T00:00:00Z',
      },
      spec: {
        containers: [{ name: 'app', image: 'busybox:1.36', imagePullPolicy: 'IfNotPresent' }],
        nodeName: 'node-1',
      },
      status: {
        phase,
        conditions: ready ? [{ type: 'Ready', status: ready }] : [],
        containerStatuses: oomKilled
          ? [
              {
                name: 'app',
                ready: ready === 'True',
                restartCount: 1,
                state: { running: { startedAt: '2025-01-01T00:01:00Z' } },
                lastState: {
                  terminated: {
                    reason: 'OOMKilled',
                    exitCode: 137,
                    containerID: 'containerd://oom',
                    startedAt: '2025-01-01T00:00:00Z',
                    finishedAt: '2025-01-01T00:00:30Z',
                  },
                },
              },
            ]
          : [],
        startTime: 0,
      },
    } as any,
    'test'
  );
}

function podList(pods: Pod[]) {
  return (
    <QueryClientProvider client={queryClient}>
      <TestContext>
        <ThemeProvider theme={theme}>
          <PodListRenderer pods={pods} metrics={null} hideCreateButton />
        </ThemeProvider>
      </TestContext>
    </QueryClientProvider>
  );
}

function getStatusFilterCombobox() {
  const statusHeader = screen
    .getAllByRole('columnheader')
    .find(header => within(header).queryByText('Status') !== null);
  expect(statusHeader).toBeDefined();
  return within(statusHeader!).getByRole('combobox');
}

function getOpenMenuOptionTexts() {
  const listbox = screen.getByRole('listbox');
  return within(listbox)
    .getAllByRole('option')
    .map(option => option.textContent?.trim() ?? '');
}

describe('PodListRenderer Status multi-select filter (real table)', () => {
  it('shows clean status options without raw composite strings and filters rows', async () => {
    const pods = [
      makePod('pod-ready', { phase: 'Running', ready: 'True' }),
      makePod('pod-not-ready', { phase: 'Running', ready: 'False' }),
      makePod('pod-oom', { phase: 'Running', ready: 'True', oomKilled: true }),
      makePod('pod-pending', { phase: 'Pending', ready: '' }),
    ];

    render(podList(pods));

    fireEvent.click(screen.getByLabelText('Show/Hide filters'));
    fireEvent.mouseDown(getStatusFilterCombobox());

    const options = getOpenMenuOptionTexts();
    expect(options.some(text => text.includes(':'))).toBe(false);
    expect(options).toEqual(
      expect.arrayContaining([
        expect.stringContaining('OOMKilled'),
        expect.stringContaining('Pending'),
        expect.stringContaining('Running'),
      ])
    );

    const oomOption = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .find(option => option.textContent?.includes('OOMKilled'));
    expect(oomOption).toBeDefined();
    fireEvent.click(oomOption!);

    await waitFor(() => {
      expect(screen.getByText('pod-oom')).toBeInTheDocument();
      expect(screen.queryByText('pod-ready')).not.toBeInTheDocument();
      expect(screen.queryByText('pod-pending')).not.toBeInTheDocument();
    });
  });

  it.each([
    ['small lists (<= 500 pods)', 1],
    ['501 -> 500 transitions across the faceting threshold', 500],
  ])(
    'preserves an active status selection when a watch update removes the last matching pod on %s',
    async (_label, runningCount) => {
      const runningPods = Array.from({ length: runningCount }, (_, index) =>
        makePod(`pod-ready-${index}`, { phase: 'Running', ready: 'True' })
      );
      const pendingPod = makePod('pod-pending', { phase: 'Pending', ready: '' });

      const rendered = render(podList([...runningPods, pendingPod]));

      fireEvent.click(screen.getByLabelText('Show/Hide filters'));
      fireEvent.mouseDown(getStatusFilterCombobox());

      const pendingOption = within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .find(option => option.textContent?.includes('Pending'));
      expect(pendingOption).toBeDefined();
      fireEvent.click(pendingOption!);

      await waitFor(() => {
        expect(screen.getByText('pod-pending')).toBeInTheDocument();
        expect(screen.queryByText('pod-ready-0')).not.toBeInTheDocument();
      });

      // Close the menu before triggering a watch update that removes the last Pending pod.
      fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });

      rendered.rerender(podList(runningPods));

      // Active selection stays visible in the filter input and selectable/deselectable in the menu.
      await waitFor(() => {
        expect(getStatusFilterCombobox()).toHaveTextContent('Pending');
      });

      fireEvent.mouseDown(getStatusFilterCombobox());
      const updatedOptions = getOpenMenuOptionTexts();
      expect(updatedOptions).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Pending'),
          expect.stringContaining('Running'),
        ])
      );

      // Deselecting Pending restores the remaining Running pods.
      const preservedPendingOption = within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .find(option => option.textContent?.includes('Pending'));
      expect(preservedPendingOption).toBeDefined();
      fireEvent.click(preservedPendingOption!);

      await waitFor(() => {
        expect(screen.getByText('pod-ready-0')).toBeInTheDocument();
      });
    }
  );
});
