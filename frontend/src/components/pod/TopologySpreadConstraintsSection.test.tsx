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
import type { KubeTopologySpreadConstraint } from '../../lib/k8s/pod';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import { TOPOLOGY_SPREAD_CONSTRAINTS } from './storyHelper';
import TopologySpreadConstraintsSection from './TopologySpreadConstraintsSection';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

function renderSection(constraints: KubeTopologySpreadConstraint[]) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <TopologySpreadConstraintsSection constraints={constraints} />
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

describe('TopologySpreadConstraintsSection', () => {
  it('lists each constraint with its key, skew, behaviour, selector and min domains', () => {
    renderSection(TOPOLOGY_SPREAD_CONSTRAINTS);

    expect(screen.getByText('Topology Spread Constraints')).toBeInTheDocument();
    expect(cells(0)).toEqual(['topology.kubernetes.io/zone', '1', 'DoNotSchedule', 'app=web', '3']);
  });

  it('shows label and expression selectors together, and - when min domains is unset', () => {
    renderSection(TOPOLOGY_SPREAD_CONSTRAINTS);

    expect(cells(1)).toEqual([
      'kubernetes.io/hostname',
      '2',
      'ScheduleAnyway',
      'app=web,release in (canary,stable)',
      '-',
    ]);
  });

  it('shows - for a constraint without a label selector', () => {
    renderSection([
      { topologyKey: 'kubernetes.io/hostname', maxSkew: 1, whenUnsatisfiable: 'DoNotSchedule' },
    ]);

    expect(cells(0)[3]).toBe('-');
  });

  it('shows that an empty label selector counts every pod in the namespace', () => {
    renderSection([
      {
        topologyKey: 'kubernetes.io/hostname',
        maxSkew: 1,
        whenUnsatisfiable: 'DoNotSchedule',
        labelSelector: {},
      },
    ]);

    expect(cells(0)[3]).toBe('All pods in the namespace');
  });

  it('renders nothing without constraints', () => {
    const { container } = renderSection([]);

    expect(container).toBeEmptyDOMElement();
  });
});
