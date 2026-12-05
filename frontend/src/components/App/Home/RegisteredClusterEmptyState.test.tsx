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
import { act } from 'react';
import { Provider } from 'react-redux';
import { describe, expect, it } from 'vitest';
import clusterProviderReducer, {
  type ClusterEmptyStateProps,
  setClusterEmptyState,
} from '../../../redux/clusterProviderSlice';
import RegisteredClusterEmptyState from './RegisteredClusterEmptyState';

function createStore() {
  return configureStore({
    reducer: {
      clusterProvider: clusterProviderReducer,
    },
    middleware: getDefaultMiddleware =>
      getDefaultMiddleware({
        serializableCheck: false,
      }),
  });
}

describe('RegisteredClusterEmptyState', () => {
  it('renders defaultContent when no custom clusterEmptyState is registered', () => {
    const store = createStore();

    render(
      <Provider store={store}>
        <RegisteredClusterEmptyState defaultContent={<div>Default empty state</div>} />
      </Provider>
    );

    expect(screen.getByText('Default empty state')).toBeInTheDocument();
  });

  it('renders a plugin-registered clusterEmptyState instead of defaultContent', () => {
    const store = createStore();
    function CustomEmptyState() {
      return <div>Custom empty state</div>;
    }
    store.dispatch(setClusterEmptyState(CustomEmptyState));

    render(
      <Provider store={store}>
        <RegisteredClusterEmptyState defaultContent={<div>Default empty state</div>} />
      </Provider>
    );

    expect(screen.getByText('Custom empty state')).toBeInTheDocument();
    expect(screen.queryByText('Default empty state')).not.toBeInTheDocument();
  });

  it('passes defaultContent to a custom wrapper component', () => {
    const store = createStore();
    function WrapperEmptyState({ defaultContent }: ClusterEmptyStateProps) {
      return (
        <div>
          <span>Custom header</span>
          {defaultContent}
        </div>
      );
    }
    store.dispatch(setClusterEmptyState(WrapperEmptyState));

    render(
      <Provider store={store}>
        <RegisteredClusterEmptyState defaultContent={<div>Default empty state</div>} />
      </Provider>
    );

    expect(screen.getByText('Custom header')).toBeInTheDocument();
    expect(screen.getByText('Default empty state')).toBeInTheDocument();
  });

  it('supports a custom component returning null and updates on dispatch', () => {
    const store = createStore();
    function EmptyNullState() {
      return null;
    }

    const { container } = render(
      <Provider store={store}>
        <RegisteredClusterEmptyState defaultContent={<div>Default empty state</div>} />
      </Provider>
    );

    expect(screen.getByText('Default empty state')).toBeInTheDocument();

    act(() => {
      store.dispatch(setClusterEmptyState(EmptyNullState));
    });

    expect(screen.queryByText('Default empty state')).not.toBeInTheDocument();
    expect(container).toBeEmptyDOMElement();
  });
});
