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
import { useLocation } from 'react-router-dom';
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

  describe('URL-backed page size and page validation (regression tests)', () => {
    const paginatedRows = Array.from({ length: 6 }, (_, index) => ({
      value: `row-${index + 1}`,
    }));

    function LocationSearchObserver() {
      const location = useLocation();
      return <span data-testid="location-search">{location.search}</span>;
    }

    it.each([
      { label: 'zero', value: '0' },
      { label: 'empty', value: '' },
      { label: 'whitespace', value: '   ' },
      { label: 'negative', value: '-5' },
      { label: 'fractional below one', value: '0.5' },
      { label: 'fractional above one', value: '2.5' },
      { label: 'non-numeric', value: 'abc' },
      { label: 'positive infinity', value: 'Infinity' },
      { label: 'negative infinity', value: '-Infinity' },
    ])('falls back to configured default for $label perPage ($value)', async ({ value }) => {
      render(
        <TestContext urlSearchParams={{ perPage: value, tab: 'overview' }}>
          <ThemeProvider theme={theme}>
            <LocationSearchObserver />
            <SimpleTable
              columns={columns}
              data={paginatedRows}
              reflectInURL
              rowsPerPage={[2, 4]}
              showPagination
            />
          </ThemeProvider>
        </TestContext>
      );

      expect(getBodyCellText()).toEqual(['row-1', 'row-2']);
      await waitFor(() =>
        expect(screen.getByTestId('location-search')).toHaveTextContent('?tab=overview')
      );
    });

    it.each(['0', '', '-5', '2.5', 'abc', 'Infinity'])(
      'falls back to configured default for prefixed invalid perPage (%s)',
      async value => {
        render(
          <TestContext urlSearchParams={{ 'values.perPage': value }}>
            <ThemeProvider theme={theme}>
              <LocationSearchObserver />
              <SimpleTable
                columns={columns}
                data={paginatedRows}
                reflectInURL="values"
                rowsPerPage={[2, 4]}
                showPagination
              />
            </ThemeProvider>
          </TestContext>
        );

        expect(getBodyCellText()).toEqual(['row-1', 'row-2']);
        await waitFor(() => expect(screen.getByTestId('location-search')).toBeEmptyDOMElement());
      }
    );

    it.each(['0', '', '-2', '1.5', 'Infinity', 'abc'])(
      'falls back to first page for invalid URL page parameter (%s)',
      async value => {
        render(
          <TestContext urlSearchParams={{ 'values.p': value, 'values.perPage': '4' }}>
            <ThemeProvider theme={theme}>
              <LocationSearchObserver />
              <SimpleTable
                columns={columns}
                data={paginatedRows}
                reflectInURL="values"
                rowsPerPage={[2, 4]}
                showPagination
              />
            </ThemeProvider>
          </TestContext>
        );

        expect(getBodyCellText()).toEqual(['row-1', 'row-2', 'row-3', 'row-4']);
        await waitFor(() =>
          expect(screen.getByTestId('location-search')).toHaveTextContent('?values.perPage=4')
        );
      }
    );

    it('falls back to stored tables_rows_per_page preference when URL perPage is invalid', () => {
      localStorage.setItem('tables_rows_per_page', '5');

      renderTable(
        {
          columns,
          data: paginatedRows,
          reflectInURL: true,
          rowsPerPage: [2, 5],
          showPagination: true,
        },
        { urlSearchParams: { perPage: '0' } }
      );

      expect(getBodyCellText()).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
    });

    it('keeps valid positive integer URL perPage values', () => {
      renderTable(
        {
          columns,
          data: paginatedRows,
          reflectInURL: 'values',
          rowsPerPage: [2, 4],
          showPagination: true,
        },
        { urlSearchParams: { 'values.perPage': '4' } }
      );

      expect(getBodyCellText()).toEqual(['row-1', 'row-2', 'row-3', 'row-4']);
    });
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
