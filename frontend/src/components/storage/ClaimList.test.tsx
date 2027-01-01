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
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import PersistentVolumeClaim from '../../lib/k8s/persistentVolumeClaim';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import VolumeClaimList from './ClaimList';
import { BASE_PVC } from './storyHelper';

function claim(name: string, storageClassName?: string) {
  return new PersistentVolumeClaim(
    {
      ...BASE_PVC,
      metadata: { ...BASE_PVC.metadata, name, uid: name },
      spec: { ...BASE_PVC.spec!, storageClassName },
    },
    'test'
  );
}

it.each([
  ['No StorageClass', 'explicit-empty'],
  ['Unassigned', 'omitted-class'],
])('filters PVCs by %s while keeping a named class linked', async (label, expectedClaim) => {
  const items = [claim('explicit-empty', ''), claim('omitted-class'), claim('named-class', 'fast')];
  const result = Object.assign([items, null] as [PersistentVolumeClaim[], null], {
    items,
    data: [],
    error: null,
    errors: [],
    isError: false,
    isLoading: false,
    isFetching: false,
    isSuccess: true,
    status: 'success' as const,
    dataUpdatedAt: 1,
  });
  const useList = vi.spyOn(PersistentVolumeClaim, 'useList').mockReturnValue(result);

  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
            <VolumeClaimList />
          </ThemeProvider>
        </TestContext>
      </QueryClientProvider>
    );
    expect(screen.getByRole('link', { name: 'fast' })).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Show/Hide filters'));
    const header = screen.getByRole('columnheader', { name: /Class Name/i });
    fireEvent.mouseDown(within(header).getByRole('combobox'));
    const menu = within(screen.getByRole('listbox'));
    expect(menu.getByRole('option', { name: /No StorageClass/ })).toBeInTheDocument();
    expect(menu.getByRole('option', { name: /Unassigned/ })).toBeInTheDocument();
    fireEvent.click(menu.getByRole('option', { name: new RegExp(label) }));

    await waitFor(() => {
      expect(screen.getByText(expectedClaim)).toBeInTheDocument();
      for (const item of items.filter(item => item.getName() !== expectedClaim)) {
        expect(screen.queryByText(item.getName())).not.toBeInTheDocument();
      }
    });
  } finally {
    useList.mockRestore();
  }
});
