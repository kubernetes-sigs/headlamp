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

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KubeCondition } from '../../lib/k8s/cluster';
import Gateway from '../../lib/k8s/gateway';
import GatewayClass from '../../lib/k8s/gatewayClass';
import { TestContext } from '../../test';
import GatewayClassList, { makeGatewayStatusLabel } from './ClassList';
import GatewayList from './GatewayList';

const { mockResourceListView } = vi.hoisted(() => ({
  mockResourceListView: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockResourceListView(props);
    return null;
  },
}));

function makeGatewayClass(conditions?: KubeCondition[]) {
  return new GatewayClass({
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'GatewayClass',
    metadata: {
      name: 'example-class',
      uid: 'gc-uid',
      creationTimestamp: '2025-01-01T00:00:00Z',
    },
    spec: {
      controllerName: 'example.com/gateway-controller',
    },
    status: {
      conditions,
    },
  });
}

function makeGateway(conditions?: KubeCondition[]) {
  return new Gateway({
    apiVersion: 'gateway.networking.k8s.io/v1',
    kind: 'Gateway',
    metadata: {
      name: 'example-gateway',
      namespace: 'default',
      uid: 'gw-uid',
      creationTimestamp: '2025-01-01T00:00:00Z',
    },
    spec: {
      gatewayClassName: 'example-class',
      listeners: [],
    },
    status: {
      conditions,
    },
  });
}

function getConditionsColumn() {
  const props = mockResourceListView.mock.calls[0][0];
  return props.columns.find((col: any) => col?.id === 'conditions');
}

describe('makeGatewayStatusLabel', () => {
  it('renders Accepted for status True', () => {
    render(
      <TestContext>
        {makeGatewayStatusLabel([{ type: 'Accepted', status: 'True', reason: 'Accepted' }])}
      </TestContext>
    );

    expect(screen.getByText('Accepted')).toBeInTheDocument();
  });

  it('renders Accepted: False for status False and shows message in tooltip', async () => {
    const user = userEvent.setup();
    render(
      <TestContext>
        {makeGatewayStatusLabel([
          {
            type: 'Accepted',
            status: 'False',
            reason: 'InvalidParameters',
            message: 'parametersRef <could not> be resolved',
          },
        ])}
      </TestContext>
    );

    const label = screen.getByText('Accepted: False');
    expect(label).toBeInTheDocument();
    await user.hover(label);
    expect(await screen.findByText('parametersRef <could not> be resolved')).toBeInTheDocument();
  });

  it('renders Accepted: Unknown for status Unknown and falls back to reason in tooltip', async () => {
    const user = userEvent.setup();
    render(
      <TestContext>
        {makeGatewayStatusLabel([
          {
            type: 'Accepted',
            status: 'Unknown',
            reason: 'WaitingForController',
          },
        ])}
      </TestContext>
    );

    const label = screen.getByText('Accepted: Unknown');
    expect(label).toBeInTheDocument();
    await user.hover(label);
    expect(await screen.findByText('WaitingForController')).toBeInTheDocument();
  });

  it('exposes the status tooltip on keyboard focus without replacing the label name', async () => {
    const user = userEvent.setup();
    render(
      <TestContext>
        {makeGatewayStatusLabel([
          {
            type: 'Accepted',
            status: 'False',
            reason: 'InvalidParameters',
            message: 'parametersRef could not be resolved',
          },
        ])}
      </TestContext>
    );

    await user.tab();
    const trigger = document.activeElement as HTMLElement;
    expect(trigger).toHaveTextContent('Accepted: False');
    expect(trigger).not.toHaveAttribute('aria-label', 'parametersRef could not be resolved');
    expect(await screen.findByText('parametersRef could not be resolved')).toBeInTheDocument();
  });

  it('does not add a tab stop when no tooltip text is available', () => {
    render(
      <TestContext>{makeGatewayStatusLabel([{ type: 'Accepted', status: 'True' }])}</TestContext>
    );

    expect(screen.getByText('Accepted').closest('[tabindex]')).toBeNull();
  });

  it('prefers Accepted even when another condition is True', () => {
    render(
      <TestContext>
        {makeGatewayStatusLabel([
          { type: 'Programmed', status: 'True' },
          { type: 'Accepted', status: 'False', reason: 'InvalidParameters' },
        ])}
      </TestContext>
    );

    expect(screen.getByText('Accepted: False')).toBeInTheDocument();
  });

  it('returns null when conditions are missing, empty, or have no recognized Accepted status', () => {
    expect(makeGatewayStatusLabel(null)).toBeNull();
    expect(makeGatewayStatusLabel([])).toBeNull();
    expect(makeGatewayStatusLabel([{ type: 'Programmed', status: 'True' }])).toBeNull();
    expect(makeGatewayStatusLabel([{ type: 'Accepted', status: 'Pending' }])).toBeNull();
    expect(makeGatewayStatusLabel([null as any, undefined as any])).toBeNull();
  });
});

describe('GatewayClassList conditions column', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it.each([
    ['True', 'Accepted'],
    ['False', 'Accepted: False'],
    ['Unknown', 'Accepted: Unknown'],
  ])('reports Accepted status %s in getValue and render', (status, expected) => {
    render(
      <TestContext>
        <GatewayClassList />
      </TestContext>
    );

    const column = getConditionsColumn();
    const gc = makeGatewayClass([{ type: 'Accepted', status }]);

    expect(column.getValue(gc)).toBe(expected);

    render(<TestContext>{column.render(gc)}</TestContext>);
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it('returns Accepted: False from getValue even when another condition is True', () => {
    render(
      <TestContext>
        <GatewayClassList />
      </TestContext>
    );

    const column = getConditionsColumn();
    const gc = makeGatewayClass([
      { type: 'Programmed', status: 'True' },
      { type: 'Accepted', status: 'False' },
    ]);

    expect(column.getValue(gc)).toBe('Accepted: False');
  });

  it('falls back to another True condition or null when Accepted is absent', () => {
    render(
      <TestContext>
        <GatewayClassList />
      </TestContext>
    );

    const column = getConditionsColumn();
    expect(column.getValue(makeGatewayClass([{ type: 'Custom', status: 'True' }]))).toBe('Custom');
    expect(
      column.getValue(
        makeGatewayClass([
          { type: 'Accepted', status: 'Pending' },
          { type: 'Custom', status: 'True' },
        ])
      )
    ).toBe('Custom');
    expect(column.getValue(makeGatewayClass([null as any, undefined as any]))).toBeNull();
    expect(column.getValue(makeGatewayClass([]))).toBeNull();
    expect(column.getValue(makeGatewayClass(undefined))).toBeNull();
  });
});

describe('GatewayList conditions column', () => {
  beforeEach(() => {
    mockResourceListView.mockReset();
  });

  it.each([
    ['True', 'Accepted'],
    ['False', 'Accepted: False'],
    ['Unknown', 'Accepted: Unknown'],
  ])('reports Accepted status %s in getValue and render', (status, expected) => {
    render(
      <TestContext>
        <GatewayList />
      </TestContext>
    );

    const column = getConditionsColumn();
    const gw = makeGateway([{ type: 'Accepted', status }]);

    expect(column.getValue(gw)).toBe(expected);

    render(<TestContext>{column.render(gw)}</TestContext>);
    expect(screen.getByText(expected)).toBeInTheDocument();
  });

  it('falls back to another True condition or null when Accepted is absent', () => {
    render(
      <TestContext>
        <GatewayList />
      </TestContext>
    );

    const column = getConditionsColumn();
    expect(column.getValue(makeGateway([{ type: 'Programmed', status: 'True' }]))).toBe(
      'Programmed'
    );
    expect(column.getValue(makeGateway([]))).toBeNull();
    expect(column.getValue(makeGateway(undefined))).toBeNull();
  });
});
