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

import { ThemeProvider } from '@mui/material/styles';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RevisionInfo } from '../../../lib/k8s/rollback';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import RevisionHistorySection from './RevisionHistorySection';

const theme = createMuiTheme({ base: 'light', name: 'light' });

function revision(number: number, image: string, isCurrent: boolean): RevisionInfo {
  return { revision: number, createdAt: '2026-01-01T00:00:00Z', images: [image], isCurrent };
}

function workload(
  {
    cluster = 'cluster-a',
    uid = 'uid-1',
    resourceVersion = '1',
  }: { cluster?: string; uid?: string; resourceVersion?: string },
  history: Promise<RevisionInfo[]>
) {
  return { cluster, metadata: { uid, resourceVersion }, getRevisionHistory: () => history } as any;
}

function section(resource: any) {
  return (
    <TestContext>
      <ThemeProvider theme={theme}>
        <RevisionHistorySection resource={resource} />
      </ThemeProvider>
    </TestContext>
  );
}

describe('RevisionHistorySection', () => {
  it('keeps the revisions on screen while a newer version of the resource loads', async () => {
    const { rerender } = render(
      section(workload({}, Promise.resolve([revision(1, 'nginx:1.28', true)])))
    );
    expect(screen.getByText('Loading revision history…')).toBeInTheDocument();
    expect(await screen.findByText('nginx:1.28')).toBeInTheDocument();

    let resolveNewer!: (history: RevisionInfo[]) => void;
    const newer = new Promise<RevisionInfo[]>(resolve => {
      resolveNewer = resolve;
    });
    rerender(section(workload({ resourceVersion: '2' }, newer)));

    expect(screen.queryByText('Loading revision history…')).not.toBeInTheDocument();
    expect(screen.getByText('nginx:1.28')).toBeInTheDocument();

    await act(async () => {
      resolveNewer([revision(2, 'nginx:1.29', true), revision(1, 'nginx:1.28', false)]);
    });
    expect(screen.getByText('nginx:1.29')).toBeInTheDocument();
  });

  it.each([
    { change: 'uid', resource: { uid: 'uid-2' } },
    { change: 'cluster', resource: { cluster: 'cluster-b' } },
  ])('does not show the old revisions when the $change changes', async ({ resource }) => {
    const { rerender } = render(
      section(workload({}, Promise.resolve([revision(1, 'nginx:1.28', true)])))
    );
    expect(await screen.findByText('nginx:1.28')).toBeInTheDocument();

    rerender(section(workload(resource, new Promise(() => {}))));

    expect(screen.getByText('Loading revision history…')).toBeInTheDocument();
    expect(screen.queryByText('nginx:1.28')).not.toBeInTheDocument();
  });
});
