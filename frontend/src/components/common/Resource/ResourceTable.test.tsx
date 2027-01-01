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
import { configureStore } from '@reduxjs/toolkit';
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadTableSettings, storeTableSettings } from '../../../helpers/tableSettings';
import { ApiError } from '../../../lib/k8s/api/v2/ApiError';
import { createMuiTheme } from '../../../lib/themes';
import { addResourceActionProvider } from '../../../redux/actionButtonsSlice';
import reducers from '../../../redux/reducers/reducers';
import { TestContext } from '../../../test';
import ResourceTable from './ResourceTable';

function createStoreWithNamespaces(namespaces: string[]) {
  return configureStore({
    reducer: reducers,
    preloadedState: {
      filter: { namespaces: new Set(namespaces) },
    },
    middleware: getDefaultMiddleware =>
      getDefaultMiddleware({
        serializableCheck: false,
        thunk: true,
      }),
  });
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('../../../lib/k8s', () => ({
  useSelectedClusters: vi.fn(() => ['test-cluster']),
}));

// Capture the props passed to Table using a hoisted holder object
const { lastTablePropsHolder } = vi.hoisted(() => ({
  lastTablePropsHolder: { current: null as any },
}));

vi.mock('../Table', () => {
  return {
    default: (props: any) => {
      lastTablePropsHolder.current = props;
      return <div data-testid="mock-table" />;
    },
  };
});

const theme = createMuiTheme({ base: 'light', name: 'light' });

const mockData = [
  {
    kind: 'Pod',
    metadata: {
      name: 'mypod1',
      namespace: 'namespace1',
      uid: 'uid1',
      creationTimestamp: '2021-12-15T14:57:13Z',
    },
  },
];

describe('ResourceTable Column Visibility', () => {
  beforeEach(() => {
    localStorage.clear();
    lastTablePropsHolder.current = null;

    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation(query => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderTable = (props: any) => {
    return render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceTable {...props} />
        </ThemeProvider>
      </TestContext>
    );
  };

  it('adds provider actions to each resource row menu', () => {
    const store = createStoreWithNamespaces([]);
    const resource = mockData[0] as any;
    const run = vi.fn();
    store.dispatch(
      addResourceActionProvider(item =>
        item.kind === 'Pod' ? [{ id: 'sync', label: 'Sync', action: run }] : []
      )
    );
    render(
      <TestContext store={store}>
        <ThemeProvider theme={theme}>
          <ResourceTable id="pod-table" columns={[]} data={[resource]} enableRowActions />
        </ThemeProvider>
      </TestContext>
    );

    const items = lastTablePropsHolder.current.renderRowActionMenuItems({
      row: { original: resource },
      closeMenu: vi.fn(),
    });
    expect(items[0].props.definition.label).toBe('Sync');
    expect(items[0].props.resource).toBe(resource);
  });

  it('keeps a row action blocked while pending after its menu items remount', async () => {
    const store = createStoreWithNamespaces([]);
    const resource = mockData[0] as any;
    let finish: () => void = () => {};
    const run = vi.fn(() => new Promise<void>(resolve => (finish = resolve)));
    store.dispatch(addResourceActionProvider(() => [{ id: 'sync', label: 'Sync', action: run }]));
    render(
      <TestContext store={store}>
        <ThemeProvider theme={theme}>
          <ResourceTable id="pod-table" columns={[]} data={[resource]} enableRowActions />
        </ThemeProvider>
      </TestContext>
    );
    const renderMenu = () =>
      render(
        <TestContext store={store}>
          {
            // Only the plugin item; the default row actions need unrelated providers.
            lastTablePropsHolder.current.renderRowActionMenuItems({
              row: { original: resource, index: 0 },
              closeMenu: vi.fn(),
            })[0]
          }
        </TestContext>
      );

    const first = renderMenu();
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Sync' }));
    });
    expect(run).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderMenu();
    const item = screen.getByRole('menuitem', { name: 'Sync' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(item);
    expect(run).toHaveBeenCalledTimes(1);

    second.unmount();
    await act(async () => finish());
    renderMenu();
    expect(screen.getByRole('menuitem', { name: 'Sync' })).not.toHaveAttribute('aria-disabled');
  });

  it('initializes column visibility with default settings if none stored', async () => {
    const columns = [
      {
        id: 'name',
        label: 'Name',
        getValue: (item: any) => item.metadata.name,
      },
      {
        id: 'namespace',
        label: 'Namespace',
        getValue: (item: any) => item.metadata.namespace,
        show: false,
      },
      {
        id: 'status',
        label: 'Status',
        getValue: () => '',
        show: true,
      },
    ];

    renderTable({
      id: 'test-table-id',
      columns,
      data: mockData,
    });

    expect(lastTablePropsHolder.current).not.toBeNull();
    // Only columns hidden by default are present, so the others can still hide responsively
    expect(lastTablePropsHolder.current.state.columnVisibility).toEqual({
      namespace: false,
    });
  });

  it('shows a watch warning while still passing loaded rows to the table', () => {
    const warning = new ApiError('Kubernetes watch disconnected', { cluster: 'test-cluster' });
    const view = renderTable({ columns: [], data: mockData, watchErrors: [warning] });
    expect(view.getByRole('alert')).toHaveTextContent(warning.message);
    expect(lastTablePropsHolder.current.data).toEqual(mockData);
    expect(lastTablePropsHolder.current.errorMessage).toBeUndefined();
  });

  it.each([false, true])(
    'retains the resource watch warning alongside caller warnings (provided=%s)',
    provided => {
      const resourceWarning = new ApiError('Resource watch stopped', { cluster: 'test-cluster' });
      const callerWarning = new ApiError('Related resource watch stopped', {
        cluster: 'test-cluster',
      });
      const listed = { items: mockData, errors: null, watchErrors: [resourceWarning] };
      const resourceClass = {
        className: 'Pod',
        pluralName: 'pods',
        useList: () => listed,
      };
      const view = renderTable({
        resourceClass,
        columns: [],
        watchErrors: provided ? [callerWarning] : undefined,
      });

      expect(view.getByText(resourceWarning.message)).toBeInTheDocument();
      if (provided) expect(view.getByText(callerWarning.message)).toBeInTheDocument();
      expect(lastTablePropsHolder.current.data).toEqual(mockData);
      expect(listed.watchErrors).toEqual([resourceWarning]);
    }
  );

  it('deduplicates a watch warning shared by the resource hook and caller', () => {
    const stopped = new ApiError('Resource watch stopped', { cluster: 'test-cluster' });
    const related = new ApiError('Related watch stopped', { cluster: 'test-cluster' });
    const listed = { items: mockData, errors: null, watchErrors: [stopped] };
    const resourceClass = {
      pluralName: 'pods',
      className: 'Pod',
      useList: () => listed,
    };
    const view = renderTable({ resourceClass, columns: [], watchErrors: [related, stopped] });
    expect(view.getAllByText(stopped.message)).toHaveLength(1);
    expect(view.getByText(related.message)).toBeVisible();
    expect(lastTablePropsHolder.current.data).toEqual(mockData);
    expect(listed.watchErrors).toEqual([stopped]);
  });

  it('loads and applies persisted settings from localStorage', async () => {
    // Save settings: name hidden (show: false), namespace shown (show: true)
    storeTableSettings('test-table-id', [
      { id: 'name', show: false },
      { id: 'namespace', show: true },
    ]);

    const columns = [
      {
        id: 'name',
        label: 'Name',
        getValue: (item: any) => item.metadata.name,
      },
      {
        id: 'namespace',
        label: 'Namespace',
        getValue: (item: any) => item.metadata.namespace,
      },
    ];

    renderTable({
      id: 'test-table-id',
      columns,
      data: mockData,
    });

    expect(lastTablePropsHolder.current).not.toBeNull();
    expect(lastTablePropsHolder.current.state.columnVisibility).toEqual({
      name: false,
      namespace: true,
    });
  });

  it('persists column visibility changes to localStorage and updates state', async () => {
    const columns = [
      {
        id: 'name',
        label: 'Name',
        getValue: (item: any) => item.metadata.name,
      },
      {
        id: 'namespace',
        label: 'Namespace',
        getValue: (item: any) => item.metadata.namespace,
      },
    ];

    renderTable({
      id: 'test-table-id',
      columns,
      data: mockData,
    });

    expect(lastTablePropsHolder.current).not.toBeNull();

    // Simulate MRT calling onColumnVisibilityChange
    act(() => {
      lastTablePropsHolder.current.onColumnVisibilityChange({
        name: false,
        namespace: true,
      });
    });

    // Check that settings are persisted in local storage
    const storedSettings = loadTableSettings('test-table-id');
    expect(storedSettings).toEqual([
      { id: 'name', show: false },
      { id: 'namespace', show: true },
    ]);

    // Check that state has updated on the next render
    expect(lastTablePropsHolder.current.state.columnVisibility).toEqual({
      name: false,
      namespace: true,
    });
  });

  it('disables faceted values when more than 500 rows are loaded', () => {
    const columns = [
      {
        id: 'name',
        label: 'Name',
        getValue: (item: any) => item.metadata.name,
      },
    ];
    const data = Array.from({ length: 501 }, (_, index) => ({
      metadata: { name: `pod-${index}` },
    })) as any[];

    const result = renderTable({ id: 'large-table', columns, data });

    expect(lastTablePropsHolder.current.enableFacetedValues).toBe(false);

    result.rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceTable id="large-table" columns={columns} data={data.slice(0, 500)} />
        </ThemeProvider>
      </TestContext>
    );

    expect(lastTablePropsHolder.current.enableFacetedValues).toBe(true);
  });

  it('shows an empty table instead of loading when asked to list from no cluster', () => {
    const useList = vi.fn(() => ({ items: null, errors: null }));
    const resourceClass = { pluralName: 'deviceclasses', className: 'DeviceClass', useList };

    renderTable({ resourceClass, columns: ['name'], clusters: [] });

    expect(useList).toHaveBeenCalledWith(expect.objectContaining({ clusters: [] }));
    expect(lastTablePropsHolder.current.loading).toBe(false);
    expect(lastTablePropsHolder.current.data).toEqual([]);
  });

  it('settles when asked to list from no cluster instead of updating again', () => {
    vi.useFakeTimers();
    try {
      const useList = vi.fn(() => ({ items: null, errors: null }));
      const resourceClass = { pluralName: 'deviceclasses', className: 'DeviceClass', useList };

      const props = { resourceClass, columns: ['name'], clusters: [] };
      const result = renderTable(props);
      result.rerender(
        <TestContext>
          <ThemeProvider theme={theme}>
            <ResourceTable {...(props as any)} />
          </ThemeProvider>
        </TestContext>
      );
      const rendersSoFar = useList.mock.calls.length;
      act(() => {
        vi.advanceTimersByTime(5000);
      });

      expect(useList).toHaveBeenCalledTimes(rendersSoFar);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes sortDescFirst to the table columns', () => {
    renderTable({
      id: 'sort-desc-first-table',
      columns: [
        { id: 'usage', label: 'Usage', getValue: () => '1', sortDescFirst: true },
        { id: 'name', label: 'Name', getValue: (item: any) => item.metadata.name },
      ],
      data: mockData,
    });

    const columns = lastTablePropsHolder.current.columns;
    expect(columns.find((column: any) => column.id === 'usage').sortDescFirst).toBe(true);
    expect(columns.find((column: any) => column.id === 'name').sortDescFirst).toBeUndefined();
  });

  it('uses searchFilter boolean result directly in kubeObjectSearch to bypass fuzzy matching', () => {
    const columns = [
      {
        id: 'name',
        label: 'Name',
        getValue: (item: any) => item.metadata.name,
      },
    ];

    const mockSearchFilter = vi.fn((item: any, search: string) => {
      if (search === 'Ready') {
        return item.isReady === true;
      }
      return undefined;
    });

    renderTable({
      id: 'structured-filter-table',
      columns,
      data: mockData,
      searchFilter: mockSearchFilter,
    });

    const kubeObjectSearch = lastTablePropsHolder.current.filterFns.kubeObjectSearch;

    // Row contains "ready" in name/column, but searchFilter returned false (item is not ready)
    const mockRowNotReady = {
      original: { metadata: { name: 'ready-worker' }, isReady: false },
      getValue: () => 'ready-worker',
      _valuesCache: { name: 'ready-worker' },
    };

    // When structured query returns false, it should bypass fuzzy matching and return false
    expect(kubeObjectSearch(mockRowNotReady, 'name', 'Ready')).toBe(false);

    // When structured query returns true, it should return true
    const mockRowReady = {
      original: { metadata: { name: 'unready-named-pod' }, isReady: true },
      getValue: () => 'unready-named-pod',
      _valuesCache: { name: 'unready-named-pod' },
    };
    expect(kubeObjectSearch(mockRowReady, 'name', 'Ready')).toBe(true);

    // When searchFilter returns undefined (non-structured query), it falls back to fuzzy match
    expect(kubeObjectSearch(mockRowNotReady, 'name', 'ready-worker')).toBe(true);
    expect(kubeObjectSearch(mockRowNotReady, 'name', 'non-existent')).toBe(false);
  });

  it('keeps fuzzy column matching when a legacy filterFunction returns false', () => {
    const columns = [
      {
        id: 'name',
        label: 'Name',
        getValue: (item: any) => item.metadata.name,
      },
    ];

    renderTable({
      id: 'legacy-filter-table',
      columns,
      data: mockData,
      filterFunction: () => false,
    });

    const kubeObjectSearch = lastTablePropsHolder.current.filterFns.kubeObjectSearch;
    const mockRow = {
      original: { metadata: { name: 'ready-worker' } },
      getValue: () => 'ready-worker',
      _valuesCache: { name: 'ready-worker' },
    };
    expect(kubeObjectSearch(mockRow, 'name', 'worker')).toBe(true);
    expect(kubeObjectSearch(mockRow, 'name', 'non-existent')).toBe(false);
    expect(kubeObjectSearch(mockRow, 'name', 'non-existent')).toBe(false);
  });

  describe('emptyActions suppression on error', () => {
    const columns = [
      {
        id: 'name',
        label: 'Name',
        getValue: (item: any) => item.metadata.name,
      },
    ];
    const actions = <span data-testid="ea" />;

    it('forwards emptyActions when there is no error', () => {
      renderTable({ columns, data: [], emptyActions: actions });
      expect(lastTablePropsHolder.current.emptyActions).toBe(actions);
    });

    it('drops emptyActions when errorMessage is set', () => {
      renderTable({ columns, data: [], emptyActions: actions, errorMessage: 'Resource not found' });
      expect(lastTablePropsHolder.current.emptyActions).toBeUndefined();
    });

    it('drops emptyActions when errors array is non-empty', () => {
      renderTable({
        columns,
        data: [],
        emptyActions: actions,
        errors: [{ cluster: 'test-cluster', error: new Error('boom') }],
      });
      expect(lastTablePropsHolder.current.emptyActions).toBeUndefined();
    });
  });
});

describe('ResourceTable noNamespaceFilter row filtering', () => {
  beforeEach(() => {
    lastTablePropsHolder.current = null;

    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation(query => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A pod from a namespace other than the one selected in the global filter.
  const otherNamespacePod = {
    kind: 'Pod',
    apiVersion: 'v1',
    metadata: { name: 'other-ns-pod', namespace: 'namespace-b', uid: 'uid-2' },
  } as any;

  it('ignores the stale global namespace filter when noNamespaceFilter is true', () => {
    const store = createStoreWithNamespaces(['namespace-a']);

    render(
      <TestContext store={store}>
        <ThemeProvider theme={theme}>
          <ResourceTable
            id="ns-scoped-table"
            columns={[]}
            data={[otherNamespacePod]}
            noNamespaceFilter
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(lastTablePropsHolder.current.filterFunction(otherNamespacePod)).toBe(true);
  });

  it('still applies the global namespace filter when noNamespaceFilter is false', () => {
    const store = createStoreWithNamespaces(['namespace-a']);

    render(
      <TestContext store={store}>
        <ThemeProvider theme={theme}>
          <ResourceTable id="ns-filtered-table" columns={[]} data={[otherNamespacePod]} />
        </ThemeProvider>
      </TestContext>
    );

    expect(lastTablePropsHolder.current.filterFunction(otherNamespacePod)).toBe(false);
  });

  it('does not mutate the global namespace filter when mounted with noNamespaceFilter', () => {
    const store = createStoreWithNamespaces(['namespace-a']);

    render(
      <TestContext store={store}>
        <ThemeProvider theme={theme}>
          <ResourceTable
            id="ns-scoped-table"
            columns={[]}
            data={[otherNamespacePod]}
            noNamespaceFilter
          />
        </ThemeProvider>
      </TestContext>
    );

    expect([...store.getState().filter.namespaces]).toEqual(['namespace-a']);
  });
});

describe("ResourceTable shared 'age' column", () => {
  beforeEach(() => {
    lastTablePropsHolder.current = null;
  });

  function renderTableWithAgeColumn(data: any[]) {
    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <ResourceTable id="age-table" columns={['age']} data={data} />
        </ThemeProvider>
      </TestContext>
    );
    return lastTablePropsHolder.current.columns.find((c: any) => c.id === 'age');
  }

  // Regression test: a row lacking metadata.creationTimestamp (e.g. a
  // namespace placeholder shown when its per-name GET was denied) used to
  // make accessorFn compute -new Date(undefined).getTime(), which is NaN and
  // breaks sorting, and hand the missing value straight to DateLabel.
  it('sorts a row with no creationTimestamp as null instead of NaN', () => {
    const ageColumn = renderTableWithAgeColumn([{ metadata: { name: 'placeholder' } }]);

    expect(ageColumn.accessorFn({ metadata: { name: 'placeholder' } })).toBeNull();
  });

  it("renders 'Unknown' for a row with no creationTimestamp, without throwing", () => {
    const ageColumn = renderTableWithAgeColumn([{ metadata: { name: 'placeholder' } }]);
    const row = { original: { metadata: { name: 'placeholder' } } };

    expect(() => render(<ageColumn.Cell row={row} />)).not.toThrow();
    expect(screen.getByText('translation|Unknown')).toBeInTheDocument();
  });

  it('still renders a real date for a row with a creationTimestamp', () => {
    const item = {
      metadata: { name: 'mypod1', creationTimestamp: '2021-12-15T14:57:13Z' },
    };
    const ageColumn = renderTableWithAgeColumn([item]);
    const row = { original: item };

    expect(ageColumn.accessorFn(item)).toBe(-new Date(item.metadata.creationTimestamp).getTime());

    render(<ageColumn.Cell row={row} />);
    expect(screen.queryByText('translation|Unknown')).not.toBeInTheDocument();
  });
});
