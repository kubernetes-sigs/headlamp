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
import { render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import VPA from '../../lib/k8s/vpa';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import VpaDetails from './Details';

const vpa = new VPA({
  apiVersion: 'autoscaling.k8s.io/v1',
  kind: 'VerticalPodAutoscaler',
  metadata: {
    name: 'example',
    namespace: 'default',
    uid: 'example-vpa',
    creationTimestamp: '2026-12-05T12:00:00Z',
  },
  spec: {
    targetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'example' },
    resourcePolicy: {
      containerPolicies: [
        {
          containerName: 'web-container',
          controlledResources: ['cpu', 'memory'],
          minAllowed: { cpu: '100m', memory: '50Mi' },
          maxAllowed: { memory: '500Mi', cpu: '1' },
        },
        { containerName: 'worker-container', controlledResources: ['cpu'], maxAllowed: {} },
      ],
    },
  },
  status: { conditions: [] },
});

vi.mock('../common/Resource', () => ({
  DetailsGrid: ({
    extraSections,
  }: {
    extraSections: (item: VPA) => { id: string; section: ReactNode }[];
  }) => extraSections(vpa).find(({ id }) => id === 'headlamp.vpa-container-policy')?.section,
}));

it('labels the resource quantities in the minimum and maximum policy columns', () => {
  render(
    <TestContext>
      <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
        <VpaDetails name="example" namespace="default" />
      </ThemeProvider>
    </TestContext>
  );

  const policy = within(screen.getByRole('row', { name: /web-container/ }));
  expect(policy.getByRole('cell', { name: 'cpu:100m,memory:50Mi' })).toBeInTheDocument();
  expect(policy.getByRole('cell', { name: 'memory:500Mi,cpu:1' })).toBeInTheDocument();

  const unbounded = within(screen.getByRole('row', { name: /worker-container/ })).getAllByRole(
    'cell'
  );
  expect(unbounded[3]).toHaveTextContent(/^$/);
  expect(unbounded[4]).toHaveTextContent(/^$/);
});
