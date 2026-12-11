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
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '../../App';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { SchedulingGatesSection } from './Details';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

const renderSection = (schedulingGates: { name: string }[], showPagination?: boolean) =>
  render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <SchedulingGatesSection schedulingGates={schedulingGates} showPagination={showPagination} />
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

  it('updates automatically without Refresh when gates are removed while viewing page 2', () => {
    const sixteenGates = Array.from({ length: 16 }, (_, i) => ({
      name: `example.com/gate-${i + 1}`,
    }));

    const view = renderSection(sixteenGates, true);

    // Page 1 shows gates 1..15; gate-16 is on page 2
    expect(screen.getByText('example.com/gate-1')).toBeVisible();
    expect(screen.queryByText('example.com/gate-16')).not.toBeInTheDocument();

    // Navigate to page 2
    fireEvent.click(screen.getByRole('button', { name: 'next page' }));
    expect(screen.getByText('example.com/gate-16')).toBeVisible();
    expect(screen.queryByText('example.com/gate-1')).not.toBeInTheDocument();

    // Remove gate-1 and gate-16 while on page 2
    const remainingGates = sixteenGates.slice(1, 15);
    view.rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SchedulingGatesSection schedulingGates={remainingGates} showPagination />
        </ThemeProvider>
      </TestContext>
    );

    // Table updates immediately without clicking Refresh
    expect(screen.queryByRole('button', { name: /refresh/i })).not.toBeInTheDocument();
    expect(screen.queryByText('example.com/gate-1')).not.toBeInTheDocument();
    expect(screen.queryByText('example.com/gate-16')).not.toBeInTheDocument();
    expect(screen.getByText('example.com/gate-2')).toBeVisible();
    expect(screen.getByText('example.com/gate-15')).toBeVisible();
  });
});
