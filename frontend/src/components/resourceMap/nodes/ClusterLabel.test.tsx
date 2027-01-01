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

import { configureStore } from '@reduxjs/toolkit';
import { render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { ClusterLabel } from './ClusterLabel';

function renderLabel(cluster: string, allClusters: Record<string, any>) {
  const store = configureStore({ reducer: { config: (state = { allClusters }) => state } });
  return render(
    <Provider store={store}>
      <ClusterLabel cluster={cluster} />
    </Provider>
  );
}

const renamed = (key: string) => ({
  name: key,
  auth_type: '',
  meta_data: { extensions: { headlamp_info: { customName: 'Production' } } },
});

describe('ClusterLabel', () => {
  it('shows the key when the cluster is unknown', () => {
    renderLabel('kind-a', {});
    expect(screen.getByText('kind-a')).toBeInTheDocument();
  });

  it('shows the display name of a renamed cluster', () => {
    renderLabel('key-a', { 'key-a': renamed('key-a') });
    expect(screen.getByText('Production')).toBeInTheDocument();
  });

  it('tells apart clusters that share a display name', () => {
    renderLabel('key-a', { 'key-a': renamed('key-a'), 'key-b': renamed('key-b') });
    expect(screen.getByText(/^Production .*key-a/)).toBeInTheDocument();
  });
});
