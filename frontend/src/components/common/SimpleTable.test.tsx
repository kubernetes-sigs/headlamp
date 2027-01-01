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
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useHistory, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../lib/themes';
import { TestContext, TestContextProps } from '../../test';
import SimpleTable, { SimpleTableProps } from './SimpleTable';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const theme = createMuiTheme({ base: 'light', name: 'light' });
const columns: SimpleTableProps['columns'] = [{ label: 'Value', datum: 'value' }];

/**
 * Renders a SimpleTable with Headlamp's providers and theme.
 *
 * @param props - Properties passed to SimpleTable.
 * @param contextProps - Optional router properties passed to TestContext.
 * @returns The Testing Library render result.
 */
function renderTable(props: SimpleTableProps, contextProps: TestContextProps = {}) {
  return render(
    <TestContext {...contextProps}>
      <ThemeProvider theme={theme}>
        <SimpleTable {...props} />
      </ThemeProvider>
    </TestContext>
  );
}

/**
 * Reads body-cell text in visual row order.
 *
 * @returns The text content for each body cell.
 */
function getBodyCellText() {
  return screen.getAllByRole('cell').map(cell => cell.textContent);
}

describe('SimpleTable', () => {
  it('allows body-cell overflow while hiding column-header overflow', () => {
    renderTable({
      columns,
      data: [{ value: 'A long value that should wrap instead of being clipped' }],
      showPagination: false,
    });

    expect(getComputedStyle(screen.getByRole('cell')).overflow).not.toBe('hidden');
    expect(getComputedStyle(screen.getByRole('columnheader')).overflow).toBe('hidden');
  });

  it('renders loading, error, and custom empty states', () => {
    const { rerender } = renderTable({ columns, data: null });

    expect(screen.getByRole('progressbar', { name: 'Loading table data' })).toBeVisible();

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SimpleTable columns={columns} data={null} errorMessage="Unable to load values" />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getByText('Unable to load values')).toBeVisible();

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SimpleTable columns={columns} data={[]} emptyMessage="No values configured" />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getAllByText('No values configured')).toHaveLength(2);
    expect(screen.getByRole('status')).toHaveTextContent('No values configured');
  });

  it('renders getter values, row colors, cell properties, and no header', () => {
    renderTable({
      columns: [
        {
          label: 'Value',
          getter: row => row.value.toUpperCase(),
          cellProps: { 'data-testid': 'value-cell' },
        },
      ],
      data: [{ value: 'ready', color: 'green' }],
      noTableHeader: true,
      showPagination: false,
    });

    expect(screen.queryByRole('columnheader')).not.toBeInTheDocument();
    expect(screen.getByTestId('value-cell')).toHaveTextContent('READY');
  });

  it('shows the no-match state when filtering removes every row', () => {
    renderTable({
      columns,
      data: [{ value: 'visible without filtering' }],
      filterFunction: () => false,
      showPagination: false,
    });

    expect(screen.getByText('No data matching the filter criteria.')).toBeVisible();
    expect(screen.getByRole('cell')).toHaveStyle({ gridColumn: 'span 1' });
  });

  it('sorts datum values in both directions', async () => {
    renderTable({
      columns: [{ label: 'Value', datum: 'value', sort: true }],
      data: [{ value: 'bravo' }, { value: 'alpha' }],
      defaultSortingColumn: 1,
      showPagination: false,
    });

    await waitFor(() => expect(getBodyCellText()).toEqual(['alpha', 'bravo']));
    fireEvent.click(screen.getByRole('button', { name: 'translation|Sort descending' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['bravo', 'alpha']));
  });

  it('sorts with getter and comparator functions', async () => {
    const { unmount } = renderTable({
      columns: [
        {
          label: 'Value',
          getter: row => row.value,
          sort: (row: { value: string }) => row.value,
        },
      ],
      data: [{ value: 'bravo' }, { value: 'alpha' }],
      defaultSortingColumn: 1,
      showPagination: false,
    });

    await waitFor(() => expect(getBodyCellText()).toEqual(['alpha', 'bravo']));
    unmount();

    renderTable({
      columns: [
        {
          label: 'Value',
          getter: row => row.value,
          sort: (left, right) => left.value.length - right.value.length,
        },
      ],
      data: [{ value: 'long' }, { value: 'x' }],
      defaultSortingColumn: -1,
      showPagination: false,
    });
    await waitFor(() => expect(getBodyCellText()).toEqual(['long', 'x']));

    fireEvent.click(screen.getByRole('button', { name: 'translation|Sort ascending' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['x', 'long']));
  });

  it.each([
    { perPage: undefined, expectedRows: 10 },
    { perPage: '5', expectedRows: 5 },
  ])('updates only the default page size when perPage is $perPage', ({ perPage, expectedRows }) => {
    const data = Array.from({ length: 20 }, (_, value) => ({ value }));
    const urlSearchParams = perPage ? { 'values.perPage': perPage } : undefined;
    const table = (rowsPerPage: number[]) => (
      <TestContext urlSearchParams={urlSearchParams}>
        <ThemeProvider theme={theme}>
          <SimpleTable
            columns={columns}
            data={data}
            reflectInURL="values"
            rowsPerPage={rowsPerPage}
          />
        </ThemeProvider>
      </TestContext>
    );

    const { rerender } = render(table([5, 10]));
    expect(getBodyCellText()).toHaveLength(5);
    rerender(table([10, 20]));
    expect(getBodyCellText()).toHaveLength(expectedRows);
  });

  it('changes pages and rows per page', async () => {
    renderTable({
      columns,
      data: [{ value: 'first' }, { value: 'second' }, { value: 'third' }],
      rowsPerPage: [1, 2],
      showPagination: true,
    });

    expect(getBodyCellText()).toEqual(['first']);
    fireEvent.click(screen.getByRole('button', { name: 'next page' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['second']));

    fireEvent.mouseDown(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: '2' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['first', 'second']));
  });

  it('returns to the first page when refreshing from a later page', async () => {
    const initialProps: SimpleTableProps = {
      columns,
      data: [{ value: 'old first' }, { value: 'old second' }],
      page: 1,
      rowsPerPage: [1],
      showPagination: true,
    };
    const { rerender } = renderTable(initialProps);
    expect(getBodyCellText()).toEqual(['old second']);

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SimpleTable {...initialProps} data={[{ value: 'new first' }, { value: 'new second' }]} />
        </ThemeProvider>
      </TestContext>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'translation|Refresh' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['new first']));
    expect(screen.queryByRole('button', { name: 'translation|Refresh' })).not.toBeInTheDocument();
  });

  it('shows replacement data when filtering returns to the first page', async () => {
    const props = { columns, page: 1, rowsPerPage: [1], showPagination: true };
    const { rerender } = renderTable({
      ...props,
      data: [{ value: 'old first' }, { value: 'second' }],
    });
    expect(getBodyCellText()).toEqual(['second']);

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SimpleTable
            {...props}
            data={[{ value: 'new first' }, { value: 'second' }]}
            filterFunction={row => row.value !== 'second'}
          />
        </ThemeProvider>
      </TestContext>
    );
    await waitFor(() => expect(getBodyCellText()).toEqual(['new first']));
    expect(screen.queryByRole('button', { name: 'translation|Refresh' })).not.toBeInTheDocument();
  });

  it('keeps the sort order when refreshing from a later page', async () => {
    const initialProps: SimpleTableProps = {
      columns: [{ label: 'Value', datum: 'value', sort: true }],
      data: [{ value: 'old b' }, { value: 'old a' }],
      defaultSortingColumn: 1,
      page: 1,
      rowsPerPage: [1],
      showPagination: true,
    };
    const { rerender } = renderTable(initialProps);
    await waitFor(() => expect(getBodyCellText()).toEqual(['old b']));

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SimpleTable {...initialProps} data={[{ value: 'new b' }, { value: 'new a' }]} />
        </ThemeProvider>
      </TestContext>
    );

    fireEvent.click(await screen.findByRole('button', { name: 'translation|Refresh' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['new a']));
  });

  it('reflects prefixed page state in the URL', () => {
    renderTable(
      {
        columns,
        data: [{ value: 'first' }, { value: 'second' }],
        reflectInURL: 'values',
        rowsPerPage: [1],
        showPagination: true,
      },
      { urlSearchParams: { 'values.p': '2' } }
    );

    const table = screen.getByRole('table');
    expect(within(table).getByRole('cell')).toHaveTextContent('second');
  });

  it('keeps URL-backed page state in sync with navigation', async () => {
    function Navigation() {
      const history = useHistory();
      const location = useLocation();
      return (
        <>
          <output data-testid="table-url">{location.search}</output>
          <button onClick={() => history.push('?values.p=2')}>Visit page 2</button>
          <button onClick={() => history.push('?values.p=2&values.perPage=2')}>Two rows</button>
          <button onClick={() => history.goBack()}>Go back</button>
        </>
      );
    }

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <Navigation />
          <SimpleTable
            columns={columns}
            data={['first', 'second', 'third', 'fourth'].map(value => ({ value }))}
            reflectInURL="values"
            rowsPerPage={[1, 2]}
            showPagination
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(getBodyCellText()).toEqual(['first']);
    fireEvent.click(screen.getByRole('button', { name: 'Visit page 2' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['second']));
    expect(screen.getByTestId('table-url')).toHaveTextContent('values.p=2');

    fireEvent.click(screen.getByRole('button', { name: 'Two rows' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['third', 'fourth']));

    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['second']));
    expect(screen.getByTestId('table-url')).not.toHaveTextContent('values.perPage');

    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['first']));
  });

  it.each([
    { from: '5', perPage: '1', to: '2' },
    { from: '3', perPage: '2', to: '3' },
  ])('uses page $to when filtering from page $from', async ({ from, perPage, to }) => {
    const data = [1, 2, 3, 4, 5].map(value => ({ value }));
    const target = `?values.p=${to}&filter=active`;
    function FilteredTable() {
      const history = useHistory();
      const { search } = useLocation();
      const filtered = new URLSearchParams(search).has('filter');
      return (
        <>
          <output data-testid="table-url">{search}</output>
          <button onClick={() => history.push(target)}>Filter</button>
          <SimpleTable
            columns={columns}
            data={data}
            filterFunction={row => !filtered || row.value <= 3}
            reflectInURL="values"
            rowsPerPage={[1, 2]}
            showPagination
          />
        </>
      );
    }

    render(
      <TestContext urlSearchParams={{ 'values.p': from, 'values.perPage': perPage }}>
        <ThemeProvider theme={theme}>
          <FilteredTable />
        </ThemeProvider>
      </TestContext>
    );

    expect(getBodyCellText()).toEqual(['5']);
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await waitFor(() => expect(getBodyCellText()).toEqual([to]));
    expect(screen.getByTestId('table-url')).toHaveTextContent(target);
  });

  it('resets the URL-backed page when rows per page changes', async () => {
    function CurrentURL() {
      return <output data-testid="table-url">{useLocation().search}</output>;
    }

    render(
      <TestContext urlSearchParams={{ 'values.p': '2' }}>
        <ThemeProvider theme={theme}>
          <CurrentURL />
          <SimpleTable
            columns={columns}
            data={[{ value: 'first' }, { value: 'second' }, { value: 'third' }]}
            reflectInURL="values"
            rowsPerPage={[1, 2]}
            showPagination
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(getBodyCellText()).toEqual(['second']);
    fireEvent.mouseDown(screen.getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: '2' }));
    await waitFor(() => expect(getBodyCellText()).toEqual(['first', 'second']));
    expect(screen.getByTestId('table-url')).toHaveTextContent('values.perPage=2');
    expect(screen.getByTestId('table-url')).not.toHaveTextContent('values.p=');
  });

  it('moves to the last valid page when filtering shrinks the result', async () => {
    const data = [{ value: 'first' }, { value: 'second' }, { value: 'third' }];
    const { rerender } = renderTable({
      columns,
      data,
      page: 2,
      rowsPerPage: [1],
      showPagination: true,
    });
    expect(getBodyCellText()).toEqual(['third']);

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <SimpleTable
            columns={columns}
            data={data}
            page={2}
            rowsPerPage={[1]}
            filterFunction={row => row.value !== 'third'}
            showPagination
          />
        </ThemeProvider>
      </TestContext>
    );
    await waitFor(() => expect(getBodyCellText()).toEqual(['second']));
  });

  describe('default sorting with nullish values (regression tests)', () => {
    it('sorts undefined string values to the bottom in both ascending and descending order', async () => {
      renderTable({
        columns: [
          { label: 'Name', datum: 'name' },
          { label: 'Zone', datum: 'zone', sort: true },
        ],
        data: [
          { name: 'Row B', zone: 'us-east-1b' },
          { name: 'Row Missing', zone: undefined },
          { name: 'Row A', zone: 'us-east-1a' },
        ],
        defaultSortingColumn: 2,
        showPagination: false,
      });

      await waitFor(() =>
        expect(getBodyCellText()).toEqual([
          'Row A',
          'us-east-1a',
          'Row B',
          'us-east-1b',
          'Row Missing',
          '',
        ])
      );

      fireEvent.click(screen.getByRole('button', { name: 'translation|Sort descending' }));
      await waitFor(() =>
        expect(getBodyCellText()).toEqual([
          'Row B',
          'us-east-1b',
          'Row A',
          'us-east-1a',
          'Row Missing',
          '',
        ])
      );
    });

    it('sorts null string values to the bottom in both ascending and descending order', async () => {
      renderTable({
        columns: [
          { label: 'Name', datum: 'name' },
          { label: 'Host', datum: 'host', sort: true },
        ],
        data: [
          { name: 'Host B', host: 'host-b' },
          { name: 'Host Missing', host: null },
          { name: 'Host A', host: 'host-a' },
        ],
        defaultSortingColumn: 2,
        showPagination: false,
      });

      await waitFor(() =>
        expect(getBodyCellText()).toEqual([
          'Host A',
          'host-a',
          'Host B',
          'host-b',
          'Host Missing',
          '',
        ])
      );

      fireEvent.click(screen.getByRole('button', { name: 'translation|Sort descending' }));
      await waitFor(() =>
        expect(getBodyCellText()).toEqual([
          'Host B',
          'host-b',
          'Host A',
          'host-a',
          'Host Missing',
          '',
        ])
      );
    });

    it('sorts numeric values correctly with 0, positive numbers, and nullish values', async () => {
      renderTable({
        columns: [
          { label: 'Name', datum: 'name' },
          { label: 'Port', datum: 'port', sort: true },
        ],
        data: [
          { name: 'web', port: 8080 },
          { name: 'none-null', port: null },
          { name: 'root', port: 0 },
          { name: 'secure', port: 443 },
          { name: 'none-undef', port: undefined },
        ],
        defaultSortingColumn: 2,
        showPagination: false,
      });

      await waitFor(() => {
        expect(getBodyCellText()).toEqual([
          'root',
          '0',
          'secure',
          '443',
          'web',
          '8080',
          'none-null',
          '',
          'none-undef',
          '',
        ]);
      });

      fireEvent.click(screen.getByRole('button', { name: 'translation|Sort descending' }));
      await waitFor(() => {
        expect(getBodyCellText()).toEqual([
          'web',
          '8080',
          'secure',
          '443',
          'root',
          '0',
          'none-null',
          '',
          'none-undef',
          '',
        ]);
      });
    });

    it('preserves existing sorting behavior for all defined values', async () => {
      renderTable({
        columns: [{ label: 'Value', datum: 'value', sort: true }],
        data: [{ value: 'charlie' }, { value: 'alpha' }, { value: 'bravo' }],
        defaultSortingColumn: 1,
        showPagination: false,
      });

      await waitFor(() => expect(getBodyCellText()).toEqual(['alpha', 'bravo', 'charlie']));

      fireEvent.click(screen.getByRole('button', { name: 'translation|Sort descending' }));
      await waitFor(() => expect(getBodyCellText()).toEqual(['charlie', 'bravo', 'alpha']));
    });

    it('groups multiple missing values at the bottom with stable ordering while sorting defined values', async () => {
      renderTable({
        columns: [
          { label: 'Name', datum: 'name' },
          { label: 'Zone', datum: 'zone', sort: true },
        ],
        data: [
          { name: 'item-3', zone: 'zone-c' },
          { name: 'item-null-1', zone: null },
          { name: 'item-1', zone: 'zone-a' },
          { name: 'item-undef-1', zone: undefined },
          { name: 'item-2', zone: 'zone-b' },
          { name: 'item-null-2', zone: null },
        ],
        defaultSortingColumn: 2,
        showPagination: false,
      });

      await waitFor(() => {
        expect(getBodyCellText()).toEqual([
          'item-1',
          'zone-a',
          'item-2',
          'zone-b',
          'item-3',
          'zone-c',
          'item-null-1',
          '',
          'item-undef-1',
          '',
          'item-null-2',
          '',
        ]);
      });

      fireEvent.click(screen.getByRole('button', { name: 'translation|Sort descending' }));
      await waitFor(() => {
        expect(getBodyCellText()).toEqual([
          'item-3',
          'zone-c',
          'item-2',
          'zone-b',
          'item-1',
          'zone-a',
          'item-null-1',
          '',
          'item-undef-1',
          '',
          'item-null-2',
          '',
        ]);
      });
    });

    it('sorts getter-based columns with nullish values to the bottom in both ascending and descending order', async () => {
      renderTable({
        columns: [
          { label: 'Name', datum: 'name' },
          {
            label: 'Role',
            getter: (row: { role?: string | null }) => row.role,
            sort: true,
          },
        ],
        data: [
          { name: 'member-b', role: 'developer' },
          { name: 'member-null', role: null },
          { name: 'member-a', role: 'admin' },
          { name: 'member-undef', role: undefined },
        ],
        defaultSortingColumn: 2,
        showPagination: false,
      });

      await waitFor(() =>
        expect(getBodyCellText()).toEqual([
          'member-a',
          'admin',
          'member-b',
          'developer',
          'member-null',
          '',
          'member-undef',
          '',
        ])
      );

      fireEvent.click(screen.getByRole('button', { name: 'translation|Sort descending' }));
      await waitFor(() =>
        expect(getBodyCellText()).toEqual([
          'member-b',
          'developer',
          'member-a',
          'admin',
          'member-null',
          '',
          'member-undef',
          '',
        ])
      );
    });
  });
});
