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

// A react testing lib example test for the Message component.
// @see https://testing-library.com/docs/react-testing-library/intro

import '@testing-library/jest-dom';
import * as PluginLib from '@kinvolk/headlamp-plugin/lib';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { beforeEach, vi } from 'vitest';
import Message from './Message';

const { mockSetting, mockConfig } = vi.hoisted(() => ({
  mockSetting: { value: undefined as string | null | undefined },
  mockConfig: { value: undefined as string | undefined },
}));

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  ConfigStore: class {
    useConfig() {
      return () =>
        mockConfig.value === undefined ? undefined : { errorMessage: mockConfig.value };
    }
  },
  Settings: {
    get: vi.fn(() => mockSetting.value),
  },
}));

describe('Message', () => {
  beforeEach(() => {
    mockSetting.value = undefined;
    mockConfig.value = undefined;
    vi.clearAllMocks();
  });

  function createStore(adminSettings = { defaults: null, clusterSettings: {} }) {
    return configureStore({
      reducer: {
        pluginConfigs: () => ({}),
        adminSettings: (state = adminSettings, action) =>
          action.type === 'test/setAdminSettings' ? action.payload : state,
      },
    });
  }

  it('renders a message', async () => {
    // Arrange
    const store = createStore();
    render(
      <Provider store={store}>
        <Message msg="Hello World" error={false} />
      </Provider>
    );

    // Act
    //   Clicking on this doesn't do anything, but it's a good example of how to
    //   find a button by its text.
    await userEvent.click(screen.getByText('# Pods: Hello World'));

    // Assert
    expect(screen.getByText(/# Pods: Hello World/i)).toBeInTheDocument();
  });

  // A test showing the error=true state
  it('renders an error message', async () => {
    // Arrange
    const store = createStore();
    render(
      <Provider store={store}>
        <Message msg="Hello World" error />
      </Provider>
    );

    // Act
    await userEvent.click(screen.getByText('Uh, pods!?'));

    // Assert
    expect(screen.getByText(/Uh, pods!?/i)).toBeInTheDocument();
  });

  it('uses the active cluster when resolving an administrator error message', () => {
    const settings = (PluginLib as any).Settings;
    mockSetting.value = 'Cluster-specific error';
    const store = createStore({
      defaults: null,
      clusterSettings: {
        'cluster-b': {
          plugins: { '@kinvolk/headlamp-pod-counter': { errorMessage: 'Cluster-specific error' } },
        },
      },
    });
    const getSetting = vi.spyOn(settings, 'get');

    render(
      <Provider store={store}>
        <Message msg="Hello World" error cluster="cluster-b" />
      </Provider>
    );

    expect(screen.getByText('Cluster-specific error')).toBeInTheDocument();
    expect(getSetting).toHaveBeenCalledWith(
      '@kinvolk/headlamp-pod-counter',
      'errorMessage',
      'cluster-b'
    );
    getSetting.mockReset();
  });

  it('does not restore a saved user message when the effective admin setting is null', () => {
    mockSetting.value = null;
    mockConfig.value = 'User override';

    render(
      <Provider store={createStore()}>
        <Message msg="Hello World" error />
      </Provider>
    );

    expect(screen.getByText('Uh, pods!?')).toBeInTheDocument();
    expect(screen.queryByText('User override')).not.toBeInTheDocument();
  });

  it('updates when administrator settings change', async () => {
    const store = createStore();
    render(
      <Provider store={store}>
        <Message msg="Hello World" error />
      </Provider>
    );
    expect(screen.getByText('Uh, pods!?')).toBeInTheDocument();

    mockSetting.value = 'Managed message';
    store.dispatch({
      type: 'test/setAdminSettings',
      payload: {
        defaults: {
          plugins: { '@kinvolk/headlamp-pod-counter': { errorMessage: 'Managed message' } },
        },
        clusterSettings: {},
      },
    });

    expect(await screen.findByText('Managed message')).toBeInTheDocument();
  });
});
