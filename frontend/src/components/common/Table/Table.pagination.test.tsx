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
import { render, screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import Table, { TableProps } from './Table';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

const theme = createMuiTheme({ base: 'light', name: 'light' });

interface RowData {
  name: string;
}

const columns: TableProps<RowData>['columns'] = [{ header: 'Name', accessorKey: 'name' }];
const rows: RowData[] = Array.from({ length: 12 }, (_, index) => ({
  name: `row-${index + 1}`,
}));

function LocationSearchObserver() {
  const location = useLocation();
  return <span data-testid="location-search">{location.search}</span>;
}

function getRenderedCellText() {
  return screen.getAllByRole('cell').map(cell => cell.textContent);
}

describe('Table URL-backed pagination regression tests', () => {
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
      <TestContext urlSearchParams={{ perPage: value, tab: 'workloads' }}>
        <ThemeProvider theme={theme}>
          <LocationSearchObserver />
          <Table columns={columns} data={rows} reflectInURL rowsPerPage={[3, 6]} />
        </ThemeProvider>
      </TestContext>
    );

    expect(getRenderedCellText()).toEqual(['row-1', 'row-2', 'row-3']);
    await waitFor(() =>
      expect(screen.getByTestId('location-search')).toHaveTextContent('?tab=workloads')
    );
  });

  it.each(['0', '', '-5', '2.5', 'abc', 'Infinity'])(
    'falls back to configured default for prefixed invalid perPage (%s)',
    async value => {
      render(
        <TestContext urlSearchParams={{ 'values.perPage': value }}>
          <ThemeProvider theme={theme}>
            <LocationSearchObserver />
            <Table columns={columns} data={rows} reflectInURL="values" rowsPerPage={[3, 6]} />
          </ThemeProvider>
        </TestContext>
      );

      expect(getRenderedCellText()).toEqual(['row-1', 'row-2', 'row-3']);
      await waitFor(() => expect(screen.getByTestId('location-search')).toBeEmptyDOMElement());
    }
  );

  it.each(['0', '', '-2', '1.5', 'Infinity', 'abc'])(
    'falls back to default page for invalid URL page parameter (%s)',
    async value => {
      render(
        <TestContext urlSearchParams={{ 'values.p': value, 'values.perPage': '6' }}>
          <ThemeProvider theme={theme}>
            <LocationSearchObserver />
            <Table columns={columns} data={rows} reflectInURL="values" rowsPerPage={[3, 6]} />
          </ThemeProvider>
        </TestContext>
      );

      expect(getRenderedCellText()).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5', 'row-6']);
      await waitFor(() =>
        expect(screen.getByTestId('location-search')).toHaveTextContent('?values.perPage=6')
      );
    }
  );

  it('falls back to stored tables_rows_per_page preference when URL perPage is invalid', () => {
    localStorage.setItem('tables_rows_per_page', '5');

    render(
      <TestContext urlSearchParams={{ perPage: '0' }}>
        <ThemeProvider theme={theme}>
          <Table columns={columns} data={rows} reflectInURL rowsPerPage={[3, 5, 10]} />
        </ThemeProvider>
      </TestContext>
    );

    expect(getRenderedCellText()).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
  });

  it('keeps valid positive integer URL perPage values for unprefixed and prefixed tables', () => {
    const first = render(
      <TestContext urlSearchParams={{ perPage: '6' }}>
        <ThemeProvider theme={theme}>
          <Table columns={columns} data={rows} reflectInURL rowsPerPage={[3, 6]} />
        </ThemeProvider>
      </TestContext>
    );

    expect(getRenderedCellText()).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5', 'row-6']);
    first.unmount();

    render(
      <TestContext urlSearchParams={{ 'values.perPage': '6' }}>
        <ThemeProvider theme={theme}>
          <Table columns={columns} data={rows} reflectInURL="values" rowsPerPage={[3, 6]} />
        </ThemeProvider>
      </TestContext>
    );

    expect(getRenderedCellText()).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5', 'row-6']);
  });
});
