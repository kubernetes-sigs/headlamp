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
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { vi } from 'vitest';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import { QueryResponse } from '../../lib/k8s/api/v2/hooks';
import ConfigMap from '../../lib/k8s/configMap';
import Event from '../../lib/k8s/event';
import { KubeObject } from '../../lib/k8s/KubeObject';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import ConfigDetails from './Details';

vi.mock('@monaco-editor/react', () => ({
  default: ({
    value,
    onChange,
  }: {
    value?: string;
    onChange: (value: string | undefined) => void;
  }) => (
    <textarea
      aria-label="Configuration editor"
      value={value}
      onChange={event => onChange(event.target.value)}
    />
  ),
}));

function makeConfigMap(
  data: Record<string, string>,
  resourceVersion: string,
  metadataOverrides: { name?: string; uid?: string } = {}
) {
  return new ConfigMap(
    {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: 'my-cm',
        namespace: 'default',
        uid: 'uid-1',
        creationTimestamp: '2025-01-01T00:00:00Z',
        resourceVersion,
        ...metadataOverrides,
      },
      data,
    },
    'test-cluster'
  );
}

function resourceResponse<T extends KubeObject>(
  resource: T | null,
  error: ApiError | null = null
): [T | null, ApiError | null] & QueryResponse<T, ApiError> {
  const tuple: [T | null, ApiError | null] = [resource, error];
  const response: QueryResponse<T, ApiError> = {
    data: resource,
    error,
    isError: error !== null,
    isLoading: resource === null && error === null,
    isFetching: resource === null && error === null,
    isSuccess: resource !== null && error === null,
    status: error ? 'error' : resource ? 'success' : 'pending',
  };
  return Object.assign(tuple, response);
}

const lightTheme = createMuiTheme({ base: 'light', name: 'light' });

describe('ConfigDetails', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupUseGet(initialItem: ConfigMap) {
    let setItem!: (next: ConfigMap) => void;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(Event, 'objectEvents').mockResolvedValue([]);
    vi.spyOn(ConfigMap, 'useGet').mockImplementation(() => {
      const [item, setState] = React.useState(initialItem);
      setItem = setState;
      return resourceResponse(item);
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <ThemeProvider theme={lightTheme}>
            <ConfigDetails name="my-cm" namespace="default" cluster="test-cluster" />
          </ThemeProvider>
        </TestContext>
      </QueryClientProvider>
    );

    return {
      deliverUpdate: (next: ConfigMap) => {
        act(() => {
          setItem(next);
        });
      },
    };
  }

  it('keeps unsaved edits when an updated ConfigMap is delivered', () => {
    const { deliverUpdate } = setupUseGet(makeConfigMap({ foo: 'initial' }, '1'));

    const editor = screen.getByRole('textbox', { name: 'Configuration editor' });
    expect(editor).toHaveValue('initial');

    fireEvent.change(editor, { target: { value: 'unsaved-edit' } });
    expect(editor).toHaveValue('unsaved-edit');

    deliverUpdate(makeConfigMap({ foo: 'patched' }, '2'));

    expect(screen.getByRole('textbox', { name: 'Configuration editor' })).toHaveValue(
      'unsaved-edit'
    );
  });

  it('shows the new value when an updated ConfigMap is delivered with no unsaved edits', () => {
    const { deliverUpdate } = setupUseGet(makeConfigMap({ foo: 'initial' }, '1'));

    expect(screen.getByRole('textbox', { name: 'Configuration editor' })).toHaveValue('initial');

    deliverUpdate(makeConfigMap({ foo: 'patched' }, '2'));

    expect(screen.getByRole('textbox', { name: 'Configuration editor' })).toHaveValue('patched');
  });

  it('shows the new ConfigMap value when a different ConfigMap is delivered', () => {
    const { deliverUpdate } = setupUseGet(
      makeConfigMap({ foo: 'value-a' }, '1', { name: 'cm-a', uid: 'uid-a' })
    );

    const editor = screen.getByRole('textbox', { name: 'Configuration editor' });
    expect(editor).toHaveValue('value-a');

    fireEvent.change(editor, { target: { value: 'unsaved-a' } });
    expect(editor).toHaveValue('unsaved-a');

    deliverUpdate(makeConfigMap({ foo: 'value-b' }, '1', { name: 'cm-b', uid: 'uid-b' }));

    expect(screen.getByRole('textbox', { name: 'Configuration editor' })).toHaveValue('value-b');
  });
});
