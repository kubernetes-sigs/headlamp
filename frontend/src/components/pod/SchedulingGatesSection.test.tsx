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
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '../../App';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { SchedulingGatesSection } from './Details';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

const renderSection = (schedulingGates: { name: string }[]) =>
  render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <SchedulingGatesSection schedulingGates={schedulingGates} />
      </ThemeProvider>
    </TestContext>
  );

describe('SchedulingGatesSection', () => {
  it('renders nothing when schedulingGates is empty', () => {
    const { container } = renderSection([]);

    expect(container).toBeEmptyDOMElement();
  });

  it('displays a single scheduling gate name', () => {
    renderSection([{ name: 'example.com/gate-1' }]);

    expect(screen.getByText('Scheduling Gates')).toBeVisible();
    expect(screen.getByText('example.com/gate-1')).toBeVisible();
  });

  it('displays multiple scheduling gate names and updates when Pod data changes', () => {
    const view = renderSection([{ name: 'example.com/gate-1' }, { name: 'example.com/gate-2' }]);

    expect(screen.getByText('example.com/gate-1')).toBeVisible();
    expect(screen.getByText('example.com/gate-2')).toBeVisible();

    view.rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SchedulingGatesSection
            schedulingGates={[{ name: 'example.com/gate-2' }, { name: 'example.com/gate-3' }]}
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByText('example.com/gate-1')).not.toBeInTheDocument();
    expect(screen.getByText('example.com/gate-2')).toBeVisible();
    expect(screen.getByText('example.com/gate-3')).toBeVisible();

    view.rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SchedulingGatesSection schedulingGates={[]} />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByText('Scheduling Gates')).not.toBeInTheDocument();
    expect(view.container).toBeEmptyDOMElement();
  });
});
