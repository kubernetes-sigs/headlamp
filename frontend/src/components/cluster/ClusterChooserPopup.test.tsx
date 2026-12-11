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

import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { setRecentCluster } from '../../helpers/recentClusters';
import { TestContext } from '../../test';
import ClusterChooserPopup from './ClusterChooserPopup';

let mockClusters: Record<string, { name: string }> = {};
let mockSelectedClusters: string[] = [];

// ClusterChooserPopup transitively pulls in k8s resource classes which have a
// circular dependency that breaks module initialisation in the test
// environment. Mock the two hooks it needs from there.
vi.mock('../../lib/k8s', () => ({
  useClustersConf: () => mockClusters,
  useSelectedClusters: () => mockSelectedClusters,
}));

beforeEach(() => {
  localStorage.clear();
  mockClusters = { cluster0: { name: 'cluster0' }, cluster1: { name: 'cluster1' } };
  mockSelectedClusters = ['cluster0'];
});

it('names the cluster listbox after the filter field', () => {
  render(
    <TestContext routerMap={{ cluster: 'cluster0' }} urlPrefix="/c">
      <ClusterChooserPopup anchor={document.body} />
    </TestContext>
  );

  expect(screen.getByRole('listbox', { name: 'Choose cluster' })).toBeInTheDocument();
});

it('keeps the recent-cluster divider out of the listbox accessibility tree', () => {
  setRecentCluster('cluster1');

  render(
    <TestContext routerMap={{ cluster: 'cluster0' }} urlPrefix="/c">
      <ClusterChooserPopup anchor={document.body} />
    </TestContext>
  );

  const listbox = screen.getByRole('listbox', { name: 'Choose cluster' });
  expect(within(listbox).getAllByRole('option')).toHaveLength(2);
  expect(within(listbox).queryByRole('separator')).not.toBeInTheDocument();
});

it('updates aria-activedescendant when clusters change while an option is active', () => {
  const { rerender } = render(
    <TestContext routerMap={{ cluster: 'cluster0' }} urlPrefix="/c">
      <ClusterChooserPopup anchor={document.body} />
    </TestContext>
  );

  const filterInput = screen.getByRole('combobox', { name: 'Choose cluster' });
  expect(filterInput).toHaveAttribute('aria-controls', 'cluster-chooser-list');
  expect(filterInput).toHaveAttribute('aria-expanded', 'true');
  fireEvent.keyDown(filterInput, { key: 'ArrowDown' });
  expect(filterInput).toHaveAttribute('aria-activedescendant', 'cluster0');

  // Remove cluster0 while activeDescendantIndex remains 0; cluster1 is now at index 0.
  mockClusters = { cluster1: { name: 'cluster1' } };
  rerender(
    <TestContext routerMap={{ cluster: 'cluster0' }} urlPrefix="/c">
      <ClusterChooserPopup anchor={document.body} />
    </TestContext>
  );

  expect(filterInput).toHaveAttribute('aria-activedescendant', 'cluster1');

  // Clear all clusters; aria-activedescendant should be cleared too.
  mockClusters = {};
  rerender(
    <TestContext routerMap={{ cluster: 'cluster0' }} urlPrefix="/c">
      <ClusterChooserPopup anchor={document.body} />
    </TestContext>
  );

  expect(filterInput).not.toHaveAttribute('aria-activedescendant');
});

it('updates current cluster selection when selectedClusters changes', () => {
  const { rerender } = render(
    <TestContext routerMap={{ cluster: 'cluster0' }} urlPrefix="/c">
      <ClusterChooserPopup anchor={document.body} />
    </TestContext>
  );

  expect(screen.getByRole('option', { name: /cluster0/ })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('option', { name: /cluster1/ })).toHaveAttribute(
    'aria-selected',
    'false'
  );

  mockSelectedClusters = ['cluster1'];
  rerender(
    <TestContext routerMap={{ cluster: 'cluster1' }} urlPrefix="/c">
      <ClusterChooserPopup anchor={document.body} />
    </TestContext>
  );

  expect(screen.getByRole('option', { name: /cluster1/ })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('option', { name: /cluster0/ })).toHaveAttribute(
    'aria-selected',
    'false'
  );
});
