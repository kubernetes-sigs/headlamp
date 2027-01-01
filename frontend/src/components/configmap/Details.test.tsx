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

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ConfigMap from '../../lib/k8s/configMap';
import { TestContext } from '../../test';
import ConfigDetails from './Details';

const { mockDetailsGrid, mockDispatch, mockClusterAction } = vi.hoisted(() => ({
  mockDetailsGrid: vi.fn(),
  mockDispatch: vi.fn(),
  mockClusterAction: vi.fn((callback: () => unknown, options: unknown) => ({
    type: 'CLUSTER_ACTION',
    callback,
    options,
  })),
}));

vi.mock('react-redux', async importOriginal => {
  const actual = await importOriginal<typeof import('react-redux')>();
  const useDispatchMock = Object.assign(() => mockDispatch, {
    withTypes: () => () => mockDispatch,
  });
  return {
    ...actual,
    useDispatch: useDispatchMock,
  };
});

vi.mock('../../redux/clusterActionSlice', async importOriginal => {
  const actual = await importOriginal<typeof import('../../redux/clusterActionSlice')>();
  return {
    ...actual,
    clusterAction: mockClusterAction,
  };
});

vi.mock('../../lib/k8s/configMap', () => ({
  default: { kind: 'ConfigMap' },
}));

vi.mock('../common/SectionBox', () => ({
  SectionBox: ({ title, children }: { title?: React.ReactNode; children?: React.ReactNode }) => (
    <section>
      {title && <h2>{title}</h2>}
      {children}
    </section>
  ),
}));

vi.mock('../common/SimpleTable', () => ({
  NameValueTable: ({ rows }: { rows: { name: React.ReactNode; value: React.ReactNode }[] }) => (
    <table>
      <tbody>
        {rows.map((row, idx) => (
          <tr key={idx}>
            <td>{row.name}</td>
            <td>{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

vi.mock('../common/Resource', () => ({
  DetailsGrid: (props: any) => {
    mockDetailsGrid(props);
    return null;
  },
  DataField: ({
    label,
    value,
    onChange,
  }: {
    label: string;
    value: string;
    onChange: (newValue: string) => void;
  }) => <input aria-label={label} value={value} onChange={e => onChange(e.target.value)} />,
}));

function makeConfigMap(
  data: Record<string, string> | undefined,
  binaryData: Record<string, string> | undefined,
  update = vi.fn()
) {
  return {
    metadata: { name: 'app-config', namespace: 'default' },
    data,
    binaryData,
    jsonData: { metadata: { name: 'app-config', namespace: 'default' }, data, binaryData },
    update,
  };
}

describe('ConfigDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
    mockDispatch.mockReset();
    mockClusterAction.mockClear();
  });

  it('passes ConfigMap resourceType, route params, and cluster to DetailsGrid', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'app-config' }}>
        <ConfigDetails cluster="primary" />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.resourceType).toBe(ConfigMap);
    expect(props.name).toBe('app-config');
    expect(props.namespace).toBe('default');
    expect(props.cluster).toBe('primary');
    expect(props.withEvents).toBe(true);
  });

  it('returns falsy from extraSections when item is null', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'app-config' }}>
        <ConfigDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.extraSections(null)).toBeFalsy();
  });

  it('renders empty states and hides Save when both data and binaryData are empty', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'app-config' }}>
        <ConfigDetails />
      </TestContext>
    );

    const sections = mockDetailsGrid.mock.calls[0][0].extraSections(makeConfigMap({}, {}));
    expect(sections[0].id).toBe('headlamp.configmap-data');

    const SectionComponent = sections[0].section;
    render(
      <TestContext>
        <SectionComponent />
      </TestContext>
    );

    expect(screen.getByText('No data in this config map')).toBeInTheDocument();
    expect(screen.getByText('No binary data in this config map')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('dispatches update with edited data and binaryData when Save is clicked', () => {
    const updateMock = vi.fn();
    const cm = makeConfigMap({ LOG_LEVEL: 'info' }, { CERT: 'YQ==' }, updateMock);

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'app-config' }}>
        <ConfigDetails />
      </TestContext>
    );

    const SectionComponent = mockDetailsGrid.mock.calls[0][0].extraSections(cm)[0].section;
    render(
      <TestContext>
        <SectionComponent />
      </TestContext>
    );

    fireEvent.change(screen.getByLabelText('LOG_LEVEL'), { target: { value: 'debug' } });
    fireEvent.change(screen.getByLabelText('CERT'), { target: { value: 'Yg==' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(mockClusterAction).toHaveBeenCalledTimes(1);
    expect(mockDispatch).toHaveBeenCalledTimes(1);

    mockClusterAction.mock.calls[0][0]();
    expect(updateMock).toHaveBeenCalledWith({
      ...cm.jsonData,
      data: { LOG_LEVEL: 'debug' },
      binaryData: { CERT: 'Yg==' },
    });
  });
});
