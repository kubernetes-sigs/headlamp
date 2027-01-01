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
import { configureStore } from '@reduxjs/toolkit';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it } from 'vitest';
import { KubeObject } from '../../../../lib/k8s/KubeObject';
import { createMuiTheme } from '../../../../lib/themes';
import { addResourceActionProvider } from '../../../../redux/actionButtonsSlice';
import reducers from '../../../../redux/reducers/reducers';
import { TestContext } from '../../../../test';
import { MainInfoHeader } from './MainInfoSectionHeader';

describe('MainInfoHeader resource actions', () => {
  it('shows actions registered for the current resource', () => {
    const store = configureStore({ reducer: reducers });
    store.dispatch(
      addResourceActionProvider(resource =>
        resource.kind === 'Deployment'
          ? [{ id: 'reconcile', label: 'Reconcile', type: 'primary', action: () => {} }]
          : []
      )
    );
    const resource = {
      kind: 'Deployment',
      metadata: { name: 'example' },
      getName: () => 'example',
    } as KubeObject;

    render(
      <TestContext store={store}>
        <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
          <MainInfoHeader resource={resource} noDefaultActions />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Reconcile' })).toBeInTheDocument();
  });
});
