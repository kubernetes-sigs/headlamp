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
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Node from '../../lib/k8s/node';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import NodeList from './List';

vi.mock('./Charts', () => ({ UsageBarChart: () => null }));
vi.mock('./UpgradeVisualizationPanel', () => ({ default: () => null }));

const theme = createMuiTheme({ base: 'light', name: 'light' });

/** Renders the list with a single node and returns the text of its Roles cell. */
async function getRolesCell(labels: { [key: string]: string }) {
  const node = new Node(
    {
      kind: 'Node',
      apiVersion: 'v1',
      metadata: { name: 'node-1', uid: '1', creationTimestamp: '2025-01-01T00:00:00Z', labels },
      spec: {},
      status: {},
    } as any,
    'cluster-a'
  );
  vi.spyOn(Node, 'useMetrics').mockReturnValue([null, null]);
  vi.spyOn(Node, 'useList').mockReturnValue({ items: [node] } as unknown as ReturnType<
    typeof Node.useList
  >);

  render(
    <QueryClientProvider client={new QueryClient()}>
      <TestContext>
        <ThemeProvider theme={theme}>
          <NodeList />
        </ThemeProvider>
      </TestContext>
    </QueryClientProvider>
  );

  const row = (await screen.findByRole('link', { name: 'node-1' })).closest('tr')!;
  const column = screen
    .getAllByRole('columnheader')
    .findIndex(header => header.textContent?.includes('Roles'));
  return within(row).getAllByRole('cell')[column].textContent;
}

describe('NodeList roles', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(query => ({
        matches: false,
        media: query,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the role from the kubernetes.io/role label', async () => {
    expect(await getRolesCell({ 'kubernetes.io/role': 'worker' })).toBe('worker');
  });

  it('shows the roles from both labels, sorted', async () => {
    expect(
      await getRolesCell({
        'node-role.kubernetes.io/worker': '',
        'kubernetes.io/role': 'infra',
      })
    ).toBe('infra, worker');
  });
});
