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
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import Table, { TableColumn } from './Table';

const theme = createMuiTheme({ base: 'light', name: 'light' });

rstest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

type Row = { name: string; namespace: string; labels: string; age: string };

const rows: Row[] = [{ name: 'pod-a', namespace: 'default', labels: 'app=a', age: '1d' }];

const columns: TableColumn<Row>[] = [
  { id: 'name', header: 'Name', accessorFn: (r: Row) => r.name },
  {
    id: 'namespace',
    header: 'Namespace',
    accessorFn: (r: Row) => r.namespace,
    responsivePriority: -2,
  },
  { id: 'labels', header: 'Labels', accessorFn: (r: Row) => r.labels, responsivePriority: -2 },
  { id: 'age', header: 'Age', accessorFn: (r: Row) => r.age, responsivePriority: 1 },
];

/**
 * Drives the ResizeObserver that Table uses to measure available width, so the
 * responsive hiding path runs in jsdom (which reports every element as 0 wide).
 */
function mockContainerWidth(width: number) {
  let currentWidth = width;
  const observers = new Set<ResizeObserverCallback>();

  testRunner.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe() {
        observers.add(this.callback);
        this.callback(
          [{ contentRect: { width: currentWidth } } as ResizeObserverEntry],
          this as any
        );
      }
      unobserve() {}
      disconnect() {
        observers.delete(this.callback);
      }
    }
  );
  testRunner
    .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
    .mockImplementation(() => currentWidth);

  return (nextWidth: number) => {
    currentWidth = nextWidth;
    observers.forEach(callback =>
      callback([{ contentRect: { width: nextWidth } } as ResizeObserverEntry], [] as any)
    );
  };
}

function renderTable(props: Partial<React.ComponentProps<typeof Table>> = {}) {
  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <Table columns={columns as any} data={rows} {...(props as any)} />
      </ThemeProvider>
    </TestContext>
  );
}

function StatefulResponsiveTable() {
  const [visibility, setVisibility] = useState<Record<string, boolean>>({});

  return (
    <TestContext>
      <ThemeProvider theme={theme}>
        <Table
          columns={columns as any}
          data={rows}
          state={{ columnVisibility: visibility }}
          onColumnVisibilityChange={updater =>
            setVisibility(old => (typeof updater === 'function' ? updater(old) : updater))
          }
        />
      </ThemeProvider>
    </TestContext>
  );
}

/**
 * Toggles a column through the "Show/Hide columns" menu, then closes the menu so
 * assertions see the table rather than the menu (both render the column name).
 */
async function toggleColumnFromChooser(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
  await user.click(screen.getByRole('button', { name: /show\/hide columns/i }));
  await user.click(await screen.findByRole('menuitemcheckbox', { name }));
  await user.keyboard('{Escape}');
  await waitFor(() =>
    expect(screen.queryByRole('menuitemcheckbox', { name })).not.toBeInTheDocument()
  );
}

const columnHeader = (name: RegExp) => screen.queryByRole('columnheader', { name });

/**
 * Reads the grid track list off the table. MUI applies `sx` as a class, so the value
 * lives in the stylesheet rather than in the element's inline style.
 */
const gridTemplateOf = (container: HTMLElement) =>
  window.getComputedStyle(container.querySelector('table') as HTMLElement).gridTemplateColumns;

describe('Table responsive column hiding', () => {
  let resizeTable: (width: number) => void;

  beforeAll(() => {
    // jsdom has no layout engine; Table only hides columns once it measures a width.
    resizeTable = mockContainerWidth(240);
  });

  afterAll(() => {
    testRunner.restoreAllMocks();
    testRunner.unstubAllGlobals();
  });

  afterEach(() => {
    resizeTable(240);
  });

  it('hides low priority columns that do not fit', async () => {
    renderTable();

    await waitFor(() => expect(columnHeader(/name/i)).toBeInTheDocument());
    expect(columnHeader(/labels/i)).not.toBeInTheDocument();
  });

  it('keeps a column visible after the user turns it back on', async () => {
    const user = userEvent.setup();
    renderTable();

    await waitFor(() => expect(columnHeader(/labels/i)).not.toBeInTheDocument());

    await toggleColumnFromChooser(user, /labels/i);

    await waitFor(() => expect(columnHeader(/labels/i)).toBeInTheDocument());
  });

  it('keeps a stateful parent value explicit against responsive hiding', async () => {
    const user = userEvent.setup();
    render(<StatefulResponsiveTable />);

    await waitFor(() => expect(columnHeader(/labels/i)).not.toBeInTheDocument());
    await toggleColumnFromChooser(user, /labels/i);

    await waitFor(() => expect(columnHeader(/labels/i)).toBeInTheDocument());
  });

  // Labels is hidden by default in ResourceTable, so it is never picked by the
  // responsive pass. Turning it on has to cost another column rather than overflow.
  it('counts a default hidden column once the user turns it on', async () => {
    const user = userEvent.setup();
    renderTable({ state: { columnVisibility: { labels: false } } } as any);

    await waitFor(() => expect(columnHeader(/name/i)).toBeInTheDocument());
    const before = screen.getAllByRole('columnheader').length;

    await toggleColumnFromChooser(user, /labels/i);

    await waitFor(() => expect(columnHeader(/labels/i)).toBeInTheDocument());
    expect(screen.getAllByRole('columnheader')).toHaveLength(before);
  });

  it('does not promote ordinary controlled defaults into explicit choices', async () => {
    renderTable({ state: { columnVisibility: { namespace: true } } } as any);

    await waitFor(() => expect(columnHeader(/name/i)).toBeInTheDocument());
    expect(columnHeader(/namespace/i)).not.toBeInTheDocument();
  });

  it('applies a newly supplied explicit true controlled value', async () => {
    const props = {
      columns: columns as any,
      data: rows,
      state: { columnVisibility: {} },
      onColumnVisibilityChange: testRunner.fn(),
    };
    const { rerender } = renderTable(props as any);

    await waitFor(() => expect(columnHeader(/labels/i)).not.toBeInTheDocument());
    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <Table {...(props as any)} state={{ columnVisibility: { labels: true } }} />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(columnHeader(/labels/i)).toBeInTheDocument());
  });

  it('does not optimistically apply a controlled choice the caller rejects', async () => {
    const user = userEvent.setup();
    const onColumnVisibilityChange = testRunner.fn();
    renderTable({ onColumnVisibilityChange } as any);

    await waitFor(() => expect(columnHeader(/labels/i)).not.toBeInTheDocument());
    await toggleColumnFromChooser(user, /labels/i);

    expect(onColumnVisibilityChange).toHaveBeenCalled();
    expect(columnHeader(/labels/i)).not.toBeInTheDocument();
  });

  it('does not revive a rejected controlled request after an unrelated caller update', async () => {
    const user = userEvent.setup();
    const onColumnVisibilityChange = testRunner.fn();
    const props = { columns: columns as any, data: rows, onColumnVisibilityChange };
    const { rerender } = renderTable(props as any);

    await waitFor(() => expect(columnHeader(/labels/i)).not.toBeInTheDocument());
    await toggleColumnFromChooser(user, /labels/i);

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <Table {...(props as any)} state={{ columnVisibility: { namespace: false } }} />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(columnHeader(/namespace/i)).not.toBeInTheDocument());
    expect(columnHeader(/labels/i)).not.toBeInTheDocument();
  });

  it('restores caller-persisted visibility as an explicit choice after remount', async () => {
    const props = {
      initialState: { columnVisibility: { labels: false } },
      state: { columnVisibility: { labels: true } },
      onColumnVisibilityChange: testRunner.fn(),
    } as any;
    const initial = renderTable(props);
    initial.unmount();

    renderTable(props);
    await waitFor(() => expect(columnHeader(/labels/i)).toBeInTheDocument());
  });

  it('retains a responsively hidden column explicitly targeted by hide all', async () => {
    const user = userEvent.setup();
    renderTable();

    await waitFor(() => expect(columnHeader(/labels/i)).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /show\/hide columns/i }));
    await user.click(await screen.findByRole('menuitem', { name: /hide all/i }));
    // The open menu hides the table from role queries.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    act(() => resizeTable(1000));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.queryAllByRole('columnheader')).toHaveLength(0);
  });

  // The actions column trails the data columns rather than competing with them for
  // space, so the responsive pass must never pick it.
  it('keeps an actions column while any data column is visible', async () => {
    const withActions: TableColumn<Row>[] = [
      ...columns,
      { id: 'actions', header: 'Actions', accessorFn: () => '' },
    ];

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <Table columns={withActions as any} data={rows} />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(columnHeader(/name/i)).toBeInTheDocument());
    expect(columnHeader(/actions/i)).toBeInTheDocument();
  });

  it('hides an actions column once every data column is hidden', async () => {
    const withActions: TableColumn<Row>[] = [
      { id: 'name', header: 'Name', accessorFn: (r: Row) => r.name },
      { id: 'actions', header: 'Actions', accessorFn: () => '' },
    ];

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <Table
            columns={withActions as any}
            data={rows}
            state={{ columnVisibility: { name: false } }}
          />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(columnHeader(/name/i)).not.toBeInTheDocument());
    expect(columnHeader(/actions/i)).not.toBeInTheDocument();
  });

  it('drops the row actions track once every data column is hidden', async () => {
    const single: TableColumn<Row>[] = [
      { id: 'name', header: 'Name', accessorFn: (r: Row) => r.name },
    ];

    const visible = renderTable({ columns: single as any, enableRowActions: true });
    await waitFor(() => expect(gridTemplateOf(visible.container)).toContain('0.05fr'));

    const hidden = renderTable({
      columns: single as any,
      enableRowActions: true,
      state: { columnVisibility: { name: false } },
    });
    await waitFor(() => expect(gridTemplateOf(hidden.container)).not.toContain('0.05fr'));
  });

  it('preserves an explicit hidden row-actions choice while data columns remain', async () => {
    const single: TableColumn<Row>[] = [
      { id: 'name', header: 'Name', accessorFn: (r: Row) => r.name },
    ];

    const hidden = renderTable({
      columns: single as any,
      enableRowActions: true,
      state: { columnVisibility: { 'mrt-row-actions': false } },
    });

    await waitFor(() => expect(gridTemplateOf(hidden.container)).not.toContain('0.05fr'));
  });

  it('forwards only the user change to a caller supplied handler', async () => {
    const user = userEvent.setup();
    const onColumnVisibilityChange = testRunner.fn();

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <Table
            columns={columns as any}
            data={rows}
            onColumnVisibilityChange={onColumnVisibilityChange}
          />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(columnHeader(/labels/i)).not.toBeInTheDocument());

    await toggleColumnFromChooser(user, /labels/i);

    expect(onColumnVisibilityChange).toHaveBeenCalled();
    expect(columnHeader(/labels/i)).not.toBeInTheDocument();

    const updater = onColumnVisibilityChange.mock.calls.at(-1)![0];
    expect(typeof updater).toBe('function');
    expect(updater({ name: true })).toEqual({ name: true, labels: true });
  });
});
