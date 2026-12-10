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
import { MemoryRouter, Route, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { setRecentCluster } from '../../helpers/recentClusters';
import { TestContext } from '../../test';
import ClusterChooserPopup from './ClusterChooserPopup';

// ClusterChooserPopup transitively pulls in k8s resource classes which have a
// circular dependency that breaks module initialisation in the test
// environment. Mock the two hooks it needs from there.
const selectedClusters = vi.hoisted(() => ({ value: ['cluster0'] }));

vi.mock('../../lib/k8s', () => ({
  useClustersConf: () => ({ cluster0: { name: 'cluster0' }, cluster1: { name: 'cluster1' } }),
  useSelectedClusters: () => selectedClusters.value,
}));

afterEach(() => {
  selectedClusters.value = ['cluster0'];
  window.history.pushState({}, '', '/');
});

function CurrentPath() {
  return <div data-testid="current-path">{useLocation().pathname}</div>;
}

function renderInClusterView(clusterParam: string) {
  const path = `/c/${clusterParam}/pods`;
  selectedClusters.value = clusterParam.split('+');
  // Some cluster helpers read the browser location, so keep it in step with the router.
  window.history.pushState({}, '', path);
  render(
    <TestContext>
      <MemoryRouter initialEntries={[path]}>
        <Route path="/c/:cluster">
          <ClusterChooserPopup anchor={document.body} />
          <CurrentPath />
        </Route>
      </MemoryRouter>
    </TestContext>
  );
}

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

it('switches to a cluster picked from a multi-cluster view', () => {
  renderInClusterView('cluster0+cluster1');

  fireEvent.click(screen.getByRole('option', { name: /cluster0/ }));

  expect(screen.getByTestId('current-path')).toHaveTextContent(/^\/c\/cluster0$/);
});

it('stays on the current page when the only current cluster is picked', () => {
  renderInClusterView('cluster0');

  fireEvent.click(screen.getByRole('option', { name: /cluster0/ }));

  expect(screen.getByTestId('current-path')).toHaveTextContent(/^\/c\/cluster0\/pods$/);
});
