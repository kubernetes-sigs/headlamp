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
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '../../App';
import Node, { type KubeNode } from '../../lib/k8s/node';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import RuntimeHandlersSection from './RuntimeHandlersSection';
import { NODE_DETAILED_DATA, NODE_WITH_RUNTIME_HANDLERS } from './storyHelper';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

function renderSection(data: KubeNode) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <RuntimeHandlersSection node={new Node(data, 'test-cluster')} />
      </ThemeProvider>
    </TestContext>
  );
}

function cells(rowIndex: number) {
  // The first row holds the column headers.
  const row = screen.getAllByRole('row')[rowIndex + 1];
  return within(row)
    .getAllByRole('cell')
    .map(cell => cell.textContent);
}

describe('RuntimeHandlersSection', () => {
  it('lists each handler with the features it supports', () => {
    renderSection(NODE_WITH_RUNTIME_HANDLERS);

    expect(screen.getByText('Runtime Handlers')).toBeInTheDocument();
    expect(cells(1)).toEqual(['runc', 'Yes', 'Yes']);
    expect(cells(2)).toEqual(['runsc', 'No', 'No']);
  });

  it('shows the unnamed handler as the default one', () => {
    renderSection(NODE_WITH_RUNTIME_HANDLERS);

    expect(cells(0)).toEqual(['Default', 'Yes', 'Yes']);
  });

  it('says a feature is unknown when the handler does not report it', () => {
    renderSection({
      ...NODE_DETAILED_DATA,
      status: { ...NODE_DETAILED_DATA.status, runtimeHandlers: [{ name: 'runc' }] },
    });

    expect(cells(0)).toEqual(['runc', 'Unknown', 'Unknown']);
  });

  it('renders nothing when the node reports no runtime handlers', () => {
    const { container } = renderSection(NODE_DETAILED_DATA);

    expect(container).toBeEmptyDOMElement();
  });
});
