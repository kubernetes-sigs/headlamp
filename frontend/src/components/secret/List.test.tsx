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
import { TestContext } from '../../test';
import SecretList from './List';
import { BASE_EMPTY_SECRET, BASE_SECRET } from './storyHelper';

const { mockListView, mockUseList, mockLoadHideHelm, mockStoreHideHelm } = vi.hoisted(() => ({
  mockListView: vi.fn(),
  mockUseList: vi.fn(),
  mockLoadHideHelm: vi.fn(() => false),
  mockStoreHideHelm: vi.fn(),
}));

vi.mock('../../lib/k8s/secret', () => ({
  default: {
    kind: 'Secret',
    useList: mockUseList,
    getErrorMessage: (err: unknown) => (err ? String(err) : null),
  },
}));

vi.mock('../../redux/filterSlice', async importOriginal => {
  const actual = await importOriginal<typeof import('../../redux/filterSlice')>();
  return {
    ...actual,
    useNamespaces: () => ['default'],
  };
});

vi.mock('./hideHelmSecrets', () => ({
  loadHideHelm: mockLoadHideHelm,
  storeHideHelm: mockStoreHideHelm,
}));

vi.mock('../common', () => ({
  CreateResourceButton: () => null,
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return <div data-testid="actions">{props.headerProps?.titleSideActions}</div>;
  },
}));

const opaqueSecret = {
  metadata: { ...BASE_SECRET.metadata, name: 'app-secret' },
  type: 'Opaque',
  data: { key1: 'val1', key2: 'val2' },
  jsonData: BASE_SECRET,
};

const helmSecret = {
  metadata: { ...BASE_EMPTY_SECRET.metadata, name: 'sh.helm.release.v1.app.v1' },
  type: 'helm.sh/release.v1',
  data: { release: 'abc' },
  jsonData: BASE_EMPTY_SECRET,
};

describe('SecretList', () => {
  beforeEach(() => {
    mockListView.mockReset();
    mockUseList.mockReset();
    mockLoadHideHelm.mockReset();
    mockLoadHideHelm.mockReturnValue(false);
    mockStoreHideHelm.mockReset();
    mockUseList.mockReturnValue({
      items: [opaqueSecret, helmSecret],
      error: null,
      errors: null,
      watchErrors: null,
      isLoading: false,
      isFetching: false,
    });
  });

  it('renders ResourceListView with expected id, title, and columns', () => {
    render(
      <TestContext>
        <SecretList />
      </TestContext>
    );

    expect(mockListView).toHaveBeenCalled();
    const props = mockListView.mock.calls[0][0];
    expect(props.id).toBe('headlamp-secrets');
    expect(props.title).toBe('Secrets');
    const columnIds = props.columns.map((c: any) => (typeof c === 'string' ? c : c.id));
    expect(columnIds).toEqual(['name', 'namespace', 'cluster', 'type', 'data', 'labels', 'age']);
  });

  it('maps the type and data column values correctly', () => {
    render(
      <TestContext>
        <SecretList />
      </TestContext>
    );

    const props = mockListView.mock.calls[0][0];
    const typeColumn = props.columns.find((c: any) => c?.id === 'type');
    const dataColumn = props.columns.find((c: any) => c?.id === 'data');

    expect(typeColumn.getValue(opaqueSecret)).toBe('Opaque');
    expect(dataColumn.getValue(opaqueSecret)).toBe(2);
    expect(
      dataColumn.getValue({
        ...opaqueSecret,
        jsonData: { ...BASE_SECRET, dataCount: 7 },
      })
    ).toBe(7);
    expect(
      dataColumn.getValue({
        ...opaqueSecret,
        data: undefined,
        jsonData: {},
      })
    ).toBe(0);
  });

  it('filters out Helm secrets and persists toggle state when Hide Helm Secrets is enabled', () => {
    render(
      <TestContext>
        <SecretList />
      </TestContext>
    );

    expect(mockListView.mock.calls[0][0].data).toEqual([opaqueSecret, helmSecret]);

    const toggle = screen.getByRole('checkbox', { name: 'Hide Helm Secrets' });
    fireEvent.click(toggle);

    expect(mockStoreHideHelm).toHaveBeenCalledWith(true);
    const latestProps = mockListView.mock.calls[mockListView.mock.calls.length - 1][0];
    expect(latestProps.data).toEqual([opaqueSecret]);
  });

  it('passes null data when Secret.useList returns no items yet', () => {
    mockUseList.mockReturnValue({
      items: null,
      error: null,
      errors: null,
      watchErrors: null,
      isLoading: true,
      isFetching: true,
    });

    render(
      <TestContext>
        <SecretList />
      </TestContext>
    );

    expect(mockListView.mock.calls[0][0].data).toBeNull();
  });
});
