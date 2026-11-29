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
import { describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import GatewayDetails from './GatewayDetails';

const { mockDetailsGrid } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
}));

vi.mock('../../lib/k8s/gateway', () => ({
  default: { kind: 'Gateway' },
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
  ConditionsTable: () => null,
}));

vi.mock('../common/Label', () => ({
  StatusLabel: ({ status, children }: any) => (
    <span data-testid="condition-label" data-status={status}>
      {children}
    </span>
  ),
}));

vi.mock('../common/SimpleTable', () => ({
  default: () => null,
  NameValueTable: ({ rows }: any) => (
    <div>
      {rows.map((row: any, index: number) => (
        <div key={index}>{row.value}</div>
      ))}
    </div>
  ),
}));

vi.mock('../common/SectionBox', () => ({
  default: ({ children }: any) => <section>{children}</section>,
}));

vi.mock('../common/Link', () => ({
  default: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key.split('|').pop() ?? key,
  }),
}));

function renderListenerCondition(type: string, status: string) {
  mockDetailsGrid.mockReset();

  render(
    <TestContext routerMap={{ namespace: 'default', name: 'gateway-a' }}>
      <GatewayDetails name="gateway-a" namespace="default" />
    </TestContext>
  );

  const props = mockDetailsGrid.mock.calls[0][0];

  const gateway = {
    jsonData: {},
    getAddresses: () => [],
    getListeners: () => [
      {
        name: 'web',
        hostname: 'example.com',
        protocol: 'HTTP',
        port: 80,
      },
    ],
    getListenerStatusByName: () => ({
      name: 'web',
      attachedRoutes: 0,
      supportedKinds: [],
      conditions: [{ type, status }],
    }),
  };

  const sections = props.extraSections(gateway);
  const listenerSection = sections.find(
    (section: any) => section.id === 'headlamp.gateway-listeners'
  );

  render(listenerSection.section);

  return screen.getByTestId('condition-label');
}

describe('GatewayDetails listener condition status', () => {
  it.each([
    ['Accepted', 'True', 'success'],
    ['Programmed', 'True', 'success'],
    ['Accepted', 'False', 'error'],
    ['Programmed', 'False', 'error'],
    ['Conflicted', 'True', 'error'],
    ['Conflicted', 'False', 'success'],
    ['Accepted', 'Unknown', ''],
  ])('%s condition with status %s uses %s label', (type, status, expected) => {
    const label = renderListenerCondition(type, status);

    expect(label).toHaveTextContent(type);
    expect(label).toHaveAttribute('data-status', expected);
  });
});
