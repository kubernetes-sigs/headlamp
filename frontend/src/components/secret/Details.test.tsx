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
import { Base64 } from 'js-base64';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import SecretDetails from './Details';
import { BASE_EMPTY_SECRET, BASE_SECRET } from './storyHelper';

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

vi.mock('../../lib/k8s/secret', () => ({
  default: { kind: 'Secret' },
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
  SecretField: ({
    value,
    nameID,
    onChange,
  }: {
    value: string;
    nameID: string;
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  }) => <input aria-label={nameID} value={value} onChange={onChange} />,
}));

function makeSecret(jsonData: typeof BASE_SECRET, update = vi.fn()) {
  return {
    metadata: jsonData.metadata,
    type: jsonData.type,
    data: jsonData.data,
    jsonData,
    update,
  };
}

describe('SecretDetails', () => {
  beforeEach(() => {
    mockDetailsGrid.mockReset();
    mockDispatch.mockReset();
    mockClusterAction.mockClear();
  });

  it('passes the Secret resource type, route params, and cluster to DetailsGrid', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-secret' }}>
        <SecretDetails cluster="test-cluster" />
      </TestContext>
    );

    expect(mockDetailsGrid).toHaveBeenCalled();
    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.name).toBe('my-secret');
    expect(props.namespace).toBe('default');
    expect(props.cluster).toBe('test-cluster');
    expect(props.withEvents).toBe(true);
  });

  it('builds extraInfo with the Secret type', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-secret' }}>
        <SecretDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const extraInfo = props.extraInfo(makeSecret(BASE_SECRET));
    expect(extraInfo).toEqual([{ name: 'Type', value: BASE_SECRET.type }]);
  });

  it('returns falsy from extraInfo and extraSections when there is no item', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-secret' }}>
        <SecretDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    expect(props.extraInfo(null)).toBeFalsy();
    expect(props.extraSections(null)).toBeFalsy();
  });

  it('renders empty content when the Secret has no data', () => {
    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-secret' }}>
        <SecretDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const sections = props.extraSections(makeSecret(BASE_EMPTY_SECRET));
    expect(sections).toHaveLength(1);
    expect(sections[0].id).toBe('headlamp.secrets-data');

    const SectionComponent = sections[0].section;
    render(
      <TestContext>
        <SectionComponent />
      </TestContext>
    );

    expect(screen.getByText('No data in this secret')).toBeInTheDocument();
  });

  it('renders data fields and dispatches an update with base64-encoded edits on save', () => {
    const updateMock = vi.fn();
    const secret = makeSecret(BASE_SECRET, updateMock);

    render(
      <TestContext routerMap={{ namespace: 'default', name: 'my-secret' }}>
        <SecretDetails />
      </TestContext>
    );

    const props = mockDetailsGrid.mock.calls[0][0];
    const SectionComponent = props.extraSections(secret)[0].section;
    render(
      <TestContext>
        <SectionComponent />
      </TestContext>
    );

    const input = screen.getByLabelText('storageClassName');
    fireEvent.change(input, { target: { value: 'fast-ssd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(mockClusterAction).toHaveBeenCalledTimes(1);
    expect(mockDispatch).toHaveBeenCalledTimes(1);

    const actionCallback = mockClusterAction.mock.calls[0][0];
    actionCallback();
    expect(updateMock).toHaveBeenCalledWith({
      ...BASE_SECRET,
      data: {
        ...BASE_SECRET.data,
        storageClassName: Base64.encode('fast-ssd'),
      },
    });
  });
});
