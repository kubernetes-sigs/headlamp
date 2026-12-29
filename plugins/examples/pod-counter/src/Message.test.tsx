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

import * as __rstestActual0 from '@kinvolk/headlamp-plugin/lib' with { rstest: 'importActual' };
import '@testing-library/jest-dom';
import * as PluginLib from '@kinvolk/headlamp-plugin/lib';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import Message, { displayedErrorMessage } from './Message';

const { mockSetting } = rstest.hoisted(() => ({
  mockSetting: { value: undefined as string | null | number | undefined },
}));

rstest.mock('@kinvolk/headlamp-plugin/lib', () => {
  const actual = __rstestActual0;
  return {
    ...actual,
    Settings: {
      ...actual.Settings,
      useValidated: testRunner.fn(() => {
        return typeof mockSetting.value === 'string'
          ? {
              valid: true,
              value: { errorMessage: mockSetting.value },
              errors: [],
            }
          : {
              valid: false,
              error: 'Invalid plugin settings',
              errors: [{ keyword: 'type', message: 'Invalid plugin settings' }],
            };
      }),
    },
  };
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

describe('Message', () => {
  beforeEach(() => {
    mockSetting.value = undefined;
    testRunner.clearAllMocks();
  });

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
    const useValidated = testRunner.spyOn(settings, 'useValidated');

    render(
      <Provider store={store}>
        <Message msg="Hello World" error cluster="cluster-b" />
      </Provider>
    );

    expect(screen.getByText('Cluster-specific error')).toBeInTheDocument();
    expect(useValidated).toHaveBeenCalledWith('@kinvolk/headlamp-pod-counter', {
      clusterName: 'cluster-b',
    });
  });

  it('does not restore a saved user message when the effective admin setting is null', () => {
    mockSetting.value = null;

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
    const { rerender } = render(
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
    rerender(
      <Provider store={store}>
        <Message msg="Hello World" error />
      </Provider>
    );

    expect(await screen.findByText('Managed message')).toBeInTheDocument();
  });
});

describe('pod counter settings validation', () => {
  it('uses the effective administrator value when no draft property exists', () => {
    expect(
      displayedErrorMessage(
        { valid: true, value: { errorMessage: 'Managed message' } },
        { valid: true, value: { errorMessage: 'Schema default' } },
        {}
      )
    ).toBe('Managed message');
  });

  it('uses a real staged draft when the property exists', () => {
    expect(
      displayedErrorMessage(
        { valid: true, value: { errorMessage: 'Managed message' } },
        { valid: true, value: { errorMessage: 'Draft message' } },
        { errorMessage: 'Draft message' }
      )
    ).toBe('Draft message');
  });

  it('uses a valid Headlamp-normalized value', () => {
    mockSetting.value = 'Try again';
    render(
      <Provider store={createStore()}>
        <Message msg="Hello World" error />
      </Provider>
    );
    expect(screen.getByText('Try again')).toBeInTheDocument();
  });

  it('fences invalid values from runtime use', () => {
    mockSetting.value = 7;
    render(
      <Provider store={createStore()}>
        <Message msg="Hello World" error />
      </Provider>
    );
    expect(screen.getByText('Uh, pods!?')).toBeInTheDocument();
  });
});
