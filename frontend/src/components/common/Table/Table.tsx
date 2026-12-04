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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import { useTheme } from '@mui/material/styles';
import MuiTable from '@mui/material/Table';
import TableCell, { TableCellProps } from '@mui/material/TableCell';
import TableHead from '@mui/material/TableHead';
import Typography from '@mui/material/Typography';
import { alpha, styled } from '@mui/system';
import { visuallyHidden } from '@mui/utils';
import { getFacetedUniqueValues } from '@tanstack/react-table';
import {
  MRT_BottomToolbar,
  MRT_Cell,
  MRT_Column,
  MRT_ColumnDef as MaterialTableColumn,
  MRT_Header,
  MRT_Row,
  MRT_TableBodyCell,
  MRT_TableHeadCell,
  MRT_TableInstance,
  MRT_TableOptions as MaterialTableOptions,
  MRT_ToggleDensePaddingButton,
  MRT_ToggleFiltersButton,
  MRT_ToggleFullScreenButton,
  MRT_ToggleGlobalFilterButton,
  MRT_TopToolbar,
  MRT_VisibilityState,
  useMaterialReactTable,
  useMRT_Rows,
} from 'material-react-table';
import { memo, ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getTablesRowsPerPage, setTablesRowsPerPage } from '../../../helpers/tablesRowsPerPage';
import { useShortcut } from '../../../lib/useShortcut';
import { useURLState } from '../../../lib/util';
import { useSettings } from '../../App/Settings/hook';
import { useQueryParamsState } from '../../resourceMap/useQueryParamsState';
import Empty from '../EmptyContent';
import Loader from '../Loader';
import { ColumnVisibilityButton } from './ColumnVisibilityButton';
import { getTableLocalization } from './tableLocalization';

/**
 * Column definition
 * We reuse the Material React Table column definition
 * Additional gridTemplate property is added because we have our own layout
 * based on the CSS grid
 *
 * @see https://www.material-react-table.com/docs/api/column-options
 */
export type TableColumn<RowItem extends Record<string, any>, Value = any> = MaterialTableColumn<
  RowItem,
  Value
> & {
  /**
   * Column width in the grid template format
   * Number values will be converted to "fr"
   * @example
   * 1
   * "1.5fr"
   * "min-content"
   */
  gridTemplate?: string | number;
  /**
   * Relative importance for the responsive layout. When space is limited, columns
   * with a lower priority are hidden first; the first column is never hidden.
   * Columns without an explicit priority default to `0`.
   * @default 0
   */
  responsivePriority?: number;
};

/**
 * All the options provided by the MRT and some of our custom behaviour
 *
 * @see https://www.material-react-table.com/docs/api/table-options
 */
export type TableProps<RowItem extends Record<string, any>> = Omit<
  MaterialTableOptions<RowItem>,
  'columns'
> & {
  columns: TableColumn<RowItem>[];
  /**
   * Message to show when the table is empty
   */
  emptyMessage?: ReactNode;
  /** Collapse the bottom toolbar when it has no pagination, status, or actions. */
  hideEmptyBottomToolbar?: boolean;
  /**
   * Optional quick-action controls rendered below {@link emptyMessage} when
   * the table has no data. Not shown for the "no filter results" case, which
   * is a user-driven state rather than an empty resource list.
   */
  emptyActions?: ReactNode;
  /**
   * Error message to show instead of the table
   */
  errorMessage?: ReactNode;
  /** Whether to reflect the page/perPage properties in the URL.
   * If assigned to a string, it will be the prefix for the page/perPage parameters.
   * If true or '', it'll reflect the parameters without a prefix.
   * By default, no parameters are reflected in the URL. */
  reflectInURL?: string | boolean;
  /**
   * Initial page to show in the table
   * Important: page is 1-indexed!
   * @default 1
   */
  initialPage?: number;
  /**
   * List of options for the rows per page selector
   * @example [15, 25, 50, 100]
   */
  rowsPerPage?: number[];
  /**
   * Function to filter the rows
   * Works in addition to the default table filtering and searching
   */
  filterFunction?: (item: RowItem) => boolean;
  /**
   * Whether to show a loading spinner
   */
  loading?: boolean;
  renderRowSelectionToolbar?: (props: { table: MRT_TableInstance<RowItem> }) => ReactNode;
  /** Additional controls beside the standard search and filter buttons. */
  renderAdditionalToolbarActions?: (props: { table: MRT_TableInstance<RowItem> }) => ReactNode;
};

// Use a zero-indexed "useURLState" hook, so pages are shown in the URL as 1-indexed
// but internally are 0-indexed.
function usePageURLState(
  key: string,
  prefix: string,
  initialPage: number
): ReturnType<typeof useURLState> {
  const [page, setPage] = useURLState(key, { defaultValue: initialPage + 1, prefix });
  const [zeroIndexPage, setZeroIndexPage] = useState(page - 1);

  useEffect(() => {
    setZeroIndexPage((zeroIndexPage: number) => {
      if (page - 1 !== zeroIndexPage) {
        return page - 1;
      }

      return zeroIndexPage;
    });
  }, [page]);

  useEffect(() => {
    setPage(zeroIndexPage + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zeroIndexPage]);

  return [zeroIndexPage, setZeroIndexPage];
}

const StyledHeadRow = styled('tr')(({ theme }) => ({
  display: 'contents',
  background: theme.palette.background.muted,
}));
const StyledRow = styled('tr')(({ theme }) => ({
  display: 'contents',
  '&[data-selected=true]': {
    background: alpha(theme.palette.primary.main, 0.2),
  },
}));
const StyledBody = styled('tbody')({ display: 'contents' });

/**
 * Approximate minimum width (px) used to decide whether a column still fits.
 */
const DEFAULT_MIN_COLUMN_WIDTH = 100;

/**
 * Upper bound for the options of a single select filter. MRT renders one unvirtualized menu
 * item per option, so a high-cardinality column (Node on a large cluster) is served its most
 * common values. This bounds what the menu has to render, it does not make a thousand items
 * cheap to open.
 */
const MAX_FILTER_OPTIONS = 1000;

/** Served when a column has no options to offer, which is what MRT reads as "no dropdown". */
const NO_FACETED_VALUES = new Map<any, number>();

/**
 * The maps MAX_FILTER_OPTIONS truncated, so the dropdown can say that it lists only part of
 * the values. Marked by identity rather than remembered per column, so a column definition
 * that changes at runtime cannot leave a stale verdict behind.
 */
const truncatedFacetedValues = new WeakSet<Map<any, number>>();

/**
 * Faceted values per row model and column. MRT rebuilds its column array on every render
 * (prepareColumns is not memoized), and TanStack binds one closure per column object along
 * with a freshly spread column definition, so neither can hold or validate a cache across
 * renders. The row model is the one identity that lives exactly as long as the values it
 * yields: TanStack freezes row.getUniqueValues per row and column for the model's lifetime,
 * so recomputing any sooner could not even observe a changed accessor.
 */
type FacetedEntry = {
  /** Every value the rows carry, independent of what the column is filtered by. */
  values: Map<any, number>;
  /**
   * What is served instead of those values, shortened or with a selection added. Only the
   * last one built is kept, along with the filter and variant it was built for.
   */
  view?: Map<any, number>;
  viewFor?: string;
};

const facetedValuesByRows = new WeakMap<object, Map<string, FacetedEntry>>();

/**
 * The options a column offers: all of its values, or the most common ones once there are more
 * than MRT can render, plus whatever a select or multi-select is filtered for in either case,
 * since those read the label of a selection back from these options. The walk behind
 * `entry.values` does not depend on the filter, so only this last step is redone when the
 * filter moves, and the resulting map keeps its identity meanwhile, which is what MRT memoizes
 * its dropdown on.
 */
function facetedView(
  entry: FacetedEntry,
  column: { getFilterValue: () => unknown },
  labelsFromOptions: boolean
) {
  // A column MRT cannot sort keeps its empty dropdown, whatever it is filtered by.
  if (entry.values === NO_FACETED_VALUES) {
    return entry.values;
  }
  // What is filtered for right now comes along whatever its count, because MRT reads the
  // label of a selected value back from these options and would render it blank once the
  // value is gone. A refresh can take a selected value out of the rows altogether, it then
  // stays offered with a count of 0. Only strings, since MRT sorts the options with
  // localeCompare. The autocomplete keeps its own input instead, and its filter is free
  // text, which must not turn into an option.
  const active = selectedOptionValues(column);
  const absent = labelsFromOptions ? [...active].filter(value => !entry.values.has(value)) : [];
  if (entry.values.size <= MAX_FILTER_OPTIONS && absent.length === 0) {
    return entry.values;
  }
  // Keyed on exactly what the view is built from, so neither a filter that only differs in
  // what was dropped above nor a column that changed its variant is served a stale view.
  const viewFor = JSON.stringify([labelsFromOptions, ...[...active].sort()]);
  if (entry.view && entry.viewFor === viewFor) {
    return entry.view;
  }
  // MRT renders one unvirtualized menu item per option, so keep the most common values,
  // which are the ones worth offering as a filter.
  const byCount = [...entry.values].sort(([, a], [, b]) => b - a);
  // Selected values come first, but they are capped too: the limit exists to bound what
  // MRT renders, and it cannot be raised by selecting more.
  const kept: [any, number][] = [
    ...byCount.filter(([value]) => active.has(value)),
    ...absent.map((value): [string, number] => [value, 0]),
  ].slice(0, MAX_FILTER_OPTIONS);
  for (const candidate of byCount) {
    if (kept.length >= MAX_FILTER_OPTIONS) {
      break;
    }
    if (!active.has(candidate[0])) {
      kept.push(candidate);
    }
  }
  entry.view = new Map(kept);
  entry.viewFor = viewFor;
  // Only a map that left values out is a shortened list, one that just added the absent
  // selection is not.
  if (entry.values.size + absent.length > kept.length) {
    truncatedFacetedValues.add(entry.view);
  }
  return entry.view;
}

/** Whether a column's options were truncated by MAX_FILTER_OPTIONS. */
function isTruncated<RowItem extends Record<string, any>>(column: MRT_Column<RowItem>) {
  return truncatedFacetedValues.has(column.getFacetedUniqueValues());
}

/**
 * Whether MRT reads the label of a selected value back from the faceted values, which the
 * select and multi-select do unless the column brings its own options. The autocomplete
 * shows its own input instead.
 */
function readsLabelsFromOptions(columnDef: TableColumn<Record<string, any>> | undefined) {
  return (
    (columnDef?.filterVariant === 'select' || columnDef?.filterVariant === 'multi-select') &&
    !columnDef.filterSelectOptions
  );
}

/** The filter values a dropdown can offer as options, which MRT requires to be strings. */
function selectedOptionValues(column: { getFilterValue: () => unknown }) {
  return new Set(
    activeFilterValues(column).filter((value): value is string => typeof value === 'string')
  );
}

/** The values a column is filtered by right now, one for select, several for multi-select. */
function activeFilterValues(column: { getFilterValue: () => unknown }) {
  const value = column.getFilterValue();
  if (Array.isArray(value)) {
    return value.filter(entry => entry !== null && entry !== undefined && entry !== '');
  }
  return value === null || value === undefined || value === '' ? [] : [value];
}

/**
 * Select-filter dropdowns get their options from MRT's faceted values, but callers turn
 * faceting off above a dataset threshold (TanStack's default builds a unique-value map for
 * every column), which left those dropdowns empty on large lists. This walks the dropdown
 * columns only, and only while their options are on screen, since MRT reads faceted values
 * on every header render. It relies on two undocumented MRT behaviors, pinned in
 * Table.facetedFilterOptions.test.tsx: caller options win over MRT's own
 * `enableFacetedValues ? ... : undefined`, and the dropdown reads faceted values regardless
 * of that flag.
 */
const getDropdownFacetedUniqueValues: NonNullable<
  MaterialTableOptions<Record<string, any>>['getFacetedUniqueValues']
> = (table, columnId) => {
  // TanStack types the option's table without MRT's additions; at runtime it is the
  // MRT instance.
  const mrtTable = table as unknown as MRT_TableInstance<Record<string, any>>;
  return () => {
    const column = table.getColumn(columnId);
    const columnDef = column?.columnDef as TableColumn<Record<string, any>> | undefined;
    const filterVariant = columnDef?.filterVariant;
    if (
      !column ||
      (filterVariant !== 'select' &&
        filterVariant !== 'multi-select' &&
        filterVariant !== 'autocomplete') ||
      // Caller options win in MRT, which then also drops the value counts these feed.
      columnDef?.filterSelectOptions
    ) {
      return NO_FACETED_VALUES;
    }
    // Only installed with faceting off, where TanStack falls back to the pre-filtered rows
    // (post-filterFunction), so the options are a superset of what the table shows and the
    // counts MRT renders next to them are dataset-wide. Narrowing them would need the
    // per-column faceted row models the guard turned off.
    const { flatRows } = column.getFacetedRowModel();
    const cachedColumns = facetedValuesByRows.get(flatRows);
    const cached = cachedColumns?.get(columnId);
    if (cached) {
      return facetedView(cached, column, readsLabelsFromOptions(columnDef));
    }
    // Nobody can see the options while the filter UI is hidden and no filter is active,
    // so do not walk the rows for them. Showing the UI re-renders the headers and lands
    // here again with the walk allowed. From there every data update walks again, which
    // measured around 8 ms per dropdown column per 10k rows.
    // Only the subheader mode ties the filter UI to showColumnFilters. The popover and custom
    // modes render it on their own terms, and the popover's open state lives inside MRT's
    // filter label, which asks for these values on every header render either way, so there is
    // nothing here to gate on. The cap and the per-row-model cache bound that idle cost.
    const optionsAreVisible =
      mrtTable.getState().showColumnFilters ||
      (mrtTable.options.columnFilterDisplayMode ?? 'subheader') !== 'subheader' ||
      column.getIsFiltered();
    if (!optionsAreVisible) {
      return NO_FACETED_VALUES;
    }
    const values = new Map<any, number>();
    // MRT sorts the options with localeCompare, so anything but a string throws during
    // the header render. Such a column keeps the empty dropdown it had before.
    let sortable = true;
    for (const row of flatRows) {
      for (const value of row.getUniqueValues(columnId) ?? []) {
        // MRT drops these before rendering the options, so they must not count either.
        if (value === null || value === undefined) {
          continue;
        }
        if (typeof value !== 'string') {
          sortable = false;
          break;
        }
        values.set(value, (values.get(value) ?? 0) + 1);
      }
      if (!sortable) {
        break;
      }
    }
    const entry: FacetedEntry = { values: sortable ? values : NO_FACETED_VALUES };
    const perColumn = cachedColumns ?? new Map();
    perColumn.set(columnId, entry);
    facetedValuesByRows.set(flatRows, perColumn);
    return facetedView(entry, column, readsLabelsFromOptions(columnDef));
  };
};

/**
 * Id MRT gives the actions column it renders for `enableRowActions`.
 */
const MRT_ROW_ACTIONS_COLUMN_ID = 'mrt-row-actions';

/**
 * Ids of the action columns, which follow the other columns in and out of view rather
 * than being toggled on their own: the caller-defined one and MRT's built-in one.
 */
const ACTIONS_COLUMN_IDS = ['actions', MRT_ROW_ACTIONS_COLUMN_ID];

/** Shared so that an absent map doesn't look like a new one on every render. */
const NO_COLUMN_VISIBILITY: MRT_VisibilityState = {};

/**
 * TanStack's own faceting, which MRT installs for every column while faceting is on. MRT does
 * not re-export it, hence the direct dependency, pinned to the exact version MRT pins so both
 * resolve to one copy. The factory holds no state, each table and column gets its own memo.
 */
const tanStackFacetedUniqueValues = getFacetedUniqueValues<Record<string, any>>();

/**
 * With faceting on, a column's options come from the rows the global filter and the other
 * columns' filters let through, so a selected value drops out once one of them or a refresh
 * takes its rows away, and MRT renders its chip (multi-select) or label (select) blank.
 * This serves TanStack's values unchanged, with only such a selection added at a count of 0,
 * and only for the dropdowns that read their labels from these options. 0 is the true number
 * of rows that match it now, so the dropdown lists it as "(0)".
 */
const getFacetedUniqueValuesKeepingSelection: NonNullable<
  MaterialTableOptions<Record<string, any>>['getFacetedUniqueValues']
> = (table, columnId) => {
  const getValues = tanStackFacetedUniqueValues(table, columnId);
  return () => {
    const values = getValues();
    const column = table.getColumn(columnId);
    // TanStack types the column def without MRT's and our additions like filterVariant.
    if (!column || !readsLabelsFromOptions(column.columnDef as TableColumn<Record<string, any>>)) {
      return values;
    }
    const absent = [...selectedOptionValues(column)].filter(value => !values.has(value));
    if (absent.length === 0) {
      return values;
    }
    // Not cached: MRT rebuilds its columns on every render, so TanStack computes a new map
    // each time anyway. Only while a column is resized or dragged does MRT reuse them, and
    // copying the map then is cheap.
    const view = new Map(values);
    for (const value of absent) {
      view.set(value, 0);
    }
    return view;
  };
};

/**
 * Tracks the current width of an element using a ResizeObserver.
 * Returns 0 until the element has been measured.
 */
function useContainerWidth(ref: React.RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) {
      return;
    }
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(entries => {
      const entry = entries[0];
      if (entry) {
        setWidth(entry.contentRect.width);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/**
 * Table component based on the Material React Table
 *
 * @see https://www.material-react-table.com/docs
 */
export default function Table<RowItem extends Record<string, any>>({
  emptyMessage,
  emptyActions,
  reflectInURL,
  initialPage = 1,
  rowsPerPage,
  filterFunction,
  errorMessage,
  loading,
  hideEmptyBottomToolbar = false,
  ...tableProps
}: TableProps<RowItem>) {
  const shouldReflectInURL = reflectInURL !== undefined && reflectInURL !== false;
  const prefix = reflectInURL === true ? '' : reflectInURL || '';
  const [page, setPage] = usePageURLState(shouldReflectInURL ? 'p' : '', prefix, initialPage);
  const filterKey = prefix ? `${prefix}filter` : 'filter';
  const [globalFilterState, setGlobalFilterState] = useState<string | undefined>(
    tableProps.initialState?.globalFilter
  );
  const [globalFilterQueryParam, setGlobalFilterQueryParam] = useQueryParamsState<
    string | undefined
  >(
    shouldReflectInURL ? filterKey : '',
    shouldReflectInURL ? tableProps.initialState?.globalFilter : undefined
  );

  // When `reflectInURL` is enabled, the filter needs to stay in sync with the URL
  // query parameter. Otherwise we keep the filter in plain React state only.
  const [globalFilter, setGlobalFilter] = shouldReflectInURL
    ? [globalFilterQueryParam, setGlobalFilterQueryParam]
    : [globalFilterState, setGlobalFilterState];

  const storeRowsPerPageOptions = useSettings('tableRowsPerPageOptions');
  const rowsPerPageOptions = rowsPerPage || storeRowsPerPageOptions;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const defaultRowsPerPage = getTablesRowsPerPage(rowsPerPageOptions[0]);
  const [pageSize, setPageSize] = useURLState(shouldReflectInURL ? 'perPage' : '', {
    defaultValue: defaultRowsPerPage,
    prefix,
  });

  const { t, i18n } = useTranslation();
  const theme = useTheme();

  // State for shift+click range selection
  const [lastSelectedRowIndex, setLastSelectedRowIndex] = useState<number | null>(null);

  // Measure the available width so we can hide columns that don't fit instead of
  // crushing them or falling back to a horizontal scrollbar (kubernetes-sigs/headlamp#1232).
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const containerWidth = useContainerWidth(tableContainerRef);

  const [initialColumnVisibility] = useState<MRT_VisibilityState>(
    tableProps.initialState?.columnVisibility ?? {}
  );

  // Columns the user toggled while the caller doesn't control the visibility.
  const [localColumnVisibility, setLocalColumnVisibility] = useState<MRT_VisibilityState>({});

  // With a change callback the caller owns the visibility: its map holds the choices it
  // accepted or restored, and a change it rejects never gets in. Without one, its map only
  // holds defaults, which responsive hiding may still override.
  const isVisibilityControlled = !!tableProps.onColumnVisibilityChange;
  const explicitColumnVisibility = isVisibilityControlled
    ? tableProps.state?.columnVisibility ?? NO_COLUMN_VISIBILITY
    : localColumnVisibility;
  const [internalActionVisibility, setInternalActionVisibility] = useState<MRT_VisibilityState>({});
  const lastInternalActionsRef = useRef<boolean | undefined>();

  // The visibility already sent in this event, so a second functional update in the same
  // event builds on the first one rather than on what was last rendered.
  const pendingColumnVisibility = useRef<MRT_VisibilityState>();

  // Provide defaults for the columns
  const tableColumns: TableColumn<RowItem>[] = useMemo(
    () =>
      tableProps.columns.map((column, i) => ({
        ...column,
        id: column.id ?? String(i),
        header: column.header || '',
      })),
    [tableProps.columns]
  );

  const tableData = useMemo(() => {
    if (!filterFunction) return tableProps.data ?? [];
    return (tableProps.data ?? []).filter(it => filterFunction(it));
  }, [tableProps.data, filterFunction]);

  const paginationSelectProps = import.meta.env.UNDER_TEST
    ? {
        inputProps: {
          SelectDisplayProps: {
            'aria-controls': 'test-id',
          },
        },
      }
    : undefined;

  const columnOrder = useMemo(() => {
    const ids: string[] = tableProps.columns.map((it, i) => it.id ?? String(i));
    if (tableProps.enableRowActions) {
      ids.push('mrt-row-actions');
    }
    if (tableProps.enableRowSelection) {
      ids.unshift('mrt-row-select');
    }

    return ids;
  }, [tableProps.columns, tableProps.enableRowActions, tableProps.enableRowSelection]);

  // Visibility before responsive hiding and before the user touched anything.
  const baseColumnVisibility = useMemo<MRT_VisibilityState>(
    () =>
      isVisibilityControlled
        ? tableProps.state?.columnVisibility ?? initialColumnVisibility
        : { ...tableProps.state?.columnVisibility, ...initialColumnVisibility },
    [isVisibilityControlled, tableProps.state?.columnVisibility, initialColumnVisibility]
  );

  // Decide which columns to hide based on the available width. Columns are hidden by
  // ascending `responsivePriority` (least important first), then right-to-left among
  // equal priority. The first column is never hidden. When everything fits, nothing
  // is hidden and the table renders as usual. Columns the user turned on, locked
  // columns, and action columns are never hidden here.
  const responsiveHidden = useMemo(() => {
    const result: MRT_VisibilityState = {};
    if (!containerWidth) {
      return result;
    }

    // Columns that would show without responsive hiding, so a column the user turned
    // on is measured even when it is hidden by default.
    const dataCols = tableColumns.filter(col => {
      const id = col.id ?? '';
      return explicitColumnVisibility[id] ?? baseColumnVisibility[id] !== false;
    });

    let reserved = 0;
    if (tableProps.enableRowSelection) {
      reserved += 44; // selection checkbox column
    }
    if (tableProps.enableRowActions) {
      reserved += 52; // row actions column
    }

    const available = containerWidth - reserved;
    let total = dataCols.length * DEFAULT_MIN_COLUMN_WIDTH;
    if (total <= available) {
      return result;
    }

    // Columns we're allowed to hide, ordered by what to drop first.
    dataCols
      .map((col, index) => ({ col, index }))
      .filter(
        ({ col, index }) =>
          index !== 0 &&
          explicitColumnVisibility[col.id ?? ''] !== true &&
          col.enableHiding !== false &&
          !ACTIONS_COLUMN_IDS.includes(col.id ?? '')
      )
      .sort((a, b) => {
        const priorityDiff = (a.col.responsivePriority ?? 0) - (b.col.responsivePriority ?? 0);
        return priorityDiff !== 0 ? priorityDiff : b.index - a.index;
      })
      .forEach(({ col }) => {
        if (total <= available) {
          return;
        }
        // MRT visibility semantics: `false` means the column is hidden.
        result[col.id ?? ''] = false;
        total -= DEFAULT_MIN_COLUMN_WIDTH;
      });
    return result;
  }, [
    containerWidth,
    tableColumns,
    baseColumnVisibility,
    tableProps.enableRowSelection,
    tableProps.enableRowActions,
    explicitColumnVisibility,
  ]);

  // An explicit choice outranks the responsive layout, so `explicitColumnVisibility`
  // is applied last.
  const mergedColumnVisibility = useMemo<MRT_VisibilityState>(() => {
    const merged: MRT_VisibilityState = {
      ...baseColumnVisibility,
      ...responsiveHidden,
      ...explicitColumnVisibility,
      ...(tableProps.enableGrouping ? { 'mrt-row-expand': false } : {}),
      ...internalActionVisibility,
    };

    for (const column of tableColumns) {
      const id = column.id ?? '';
      const callerVisibility = tableProps.state?.columnVisibility?.[id];
      if (column.enableHiding === false && callerVisibility !== undefined) {
        merged[id] = callerVisibility;
      }
    }

    const dataColumns = tableColumns.filter(col => !ACTIONS_COLUMN_IDS.includes(col.id ?? ''));
    if (dataColumns.length === 0) {
      return merged;
    }

    const allDataColumnsHidden = dataColumns.every(col => merged[col.id ?? ''] === false);
    const presentActionIds = ACTIONS_COLUMN_IDS.filter(
      id =>
        tableColumns.some(col => (col.id ?? '') === id) ||
        (id === MRT_ROW_ACTIONS_COLUMN_ID && tableProps.enableRowActions)
    );

    if (allDataColumnsHidden) {
      presentActionIds.forEach(id => {
        merged[id] = false;
      });
    }

    return merged;
  }, [
    baseColumnVisibility,
    responsiveHidden,
    explicitColumnVisibility,
    tableColumns,
    tableProps.enableRowActions,
    tableProps.enableGrouping,
    tableProps.state?.columnVisibility,
    internalActionVisibility,
  ]);

  // With faceting on, MRT installs TanStack's own implementation for every column, which is
  // only wrapped to keep a selection's label. getDropdownFacetedUniqueValues fills the gap it
  // leaves behind when faceting is off. A caller's own implementation is left alone either way.
  const facetingOffFallback = !tableProps.enableFacetedValues && !tableProps.getFacetedUniqueValues;
  const facetedValuesImplementation = tableProps.getFacetedUniqueValues
    ? undefined
    : facetingOffFallback
    ? getDropdownFacetedUniqueValues
    : getFacetedUniqueValuesKeepingSelection;

  const table = useMaterialReactTable({
    ...tableProps,
    columns: tableColumns ?? [],
    data: tableData,
    // The key has to be absent, not undefined, where the caller brings its own: it is spread
    // above, and an undefined value would override it.
    // Both implementations only read generic column metadata, so the erased row type is safe.
    ...(facetedValuesImplementation
      ? {
          getFacetedUniqueValues:
            facetedValuesImplementation as MaterialTableOptions<RowItem>['getFacetedUniqueValues'],
        }
      : {}),
    // Say so when the dropdown lists only part of the values. MRT renders this text field
    // for every filter variant, so all three dropdowns carry the note in the same place.
    muiFilterTextFieldProps: args => {
      const callerProps =
        (typeof tableProps.muiFilterTextFieldProps === 'function'
          ? tableProps.muiFilterTextFieldProps(args)
          : tableProps.muiFilterTextFieldProps) ?? {};
      // Only getDropdownFacetedUniqueValues marks a map as truncated.
      if (!facetingOffFallback || !isTruncated(args.column)) {
        return callerProps;
      }
      // That spot already carries MRT's filter-mode label where modes are enabled, and saying
      // which mode is active beats saying that the list is shortened. MRT decides that from
      // the table-level flag, with the column able to opt out only. A caller-provided
      // helperText keeps precedence too, as it did before the note existed.
      const columnDef = args.column.columnDef as TableColumn<RowItem>;
      const filterModeOptions =
        columnDef.columnFilterModeOptions ?? tableProps.columnFilterModeOptions;
      const showsFilterMode =
        tableProps.enableColumnFilterModes &&
        columnDef.enableColumnFilterModes !== false &&
        (filterModeOptions === undefined || !!filterModeOptions?.length);
      if (showsFilterMode || callerProps.helperText !== undefined) {
        return callerProps;
      }
      const callerSx = callerProps.FormHelperTextProps?.sx;
      return {
        ...callerProps,
        // MRT keeps its helper text on one line, which this note is too long for in a column
        // that starts at 120px, so it may wrap here.
        FormHelperTextProps: {
          ...callerProps.FormHelperTextProps,
          // An sx can be an object, a callback or an array of those, so the caller's goes on
          // top as another entry rather than being spread into this one.
          sx: [
            { fontSize: '0.75rem', lineHeight: '1rem', whiteSpace: 'normal' },
            ...(Array.isArray(callerSx) ? callerSx : [callerSx]),
          ],
        },
        helperText: t('Showing {{max}} values, some less common ones are not listed', {
          max: MAX_FILTER_OPTIONS,
        }),
      };
    },
    enablePagination: tableData.length > rowsPerPageOptions[0],
    enableDensityToggle: tableProps.enableDensityToggle ?? false,
    enableFullScreenToggle: tableProps.enableFullScreenToggle ?? false,
    // MRT adds a drag handle to every header when grouping is enabled, for drag-to-group.
    // Grouping is driven by the caller's state here, so only show it when asked for.
    ...(tableProps.enableGrouping && tableProps.enableColumnDragging === undefined
      ? { enableColumnDragging: false }
      : {}),
    // Group headings are rendered without a checkbox, so they can't be selected, and
    // selecting rows never reaches the rows of a collapsed group or of another page.
    ...(tableProps.enableGrouping && tableProps.enableRowSelection
      ? {
          enableRowSelection: (row: MRT_Row<RowItem>) =>
            !row.getIsGrouped() &&
            (typeof tableProps.enableRowSelection === 'function'
              ? tableProps.enableRowSelection(row)
              : true),
          enableSubRowSelection: false,
        }
      : {}),
    enableColumnActions: false,
    localization: getTableLocalization(i18n.resolvedLanguage || i18n.language),
    autoResetAll: false,
    icons: {
      ...tableProps.icons,
      MoreHorizIcon: () => <Icon icon="mdi:more-vert" />,
    },
    onPaginationChange: (updater: any) => {
      if (!tableProps.data?.length) return;
      const pagination = updater({ pageIndex: Number(page) - 1, pageSize: Number(pageSize) });
      setPage(pagination.pageIndex + 1);
      setPageSize(pagination.pageSize);
      if (pagination.pageSize !== Number(pageSize)) {
        setTablesRowsPerPage(pagination.pageSize);
      }
    },
    onGlobalFilterChange: setGlobalFilter,
    onColumnVisibilityChange: (
      updater: MRT_VisibilityState | ((old: MRT_VisibilityState) => MRT_VisibilityState)
    ) => {
      const isUpdater = typeof updater === 'function';
      const previous = pendingColumnVisibility.current ?? mergedColumnVisibility;
      const next = isUpdater ? updater(previous) : updater;
      const knownIds = new Set([
        ...tableColumns.map(col => col.id ?? ''),
        ...Object.keys(previous),
        ...Object.keys(next),
      ]);
      // Replaying a functional updater against inverse visibility distinguishes a column
      // explicitly assigned false/true by actions such as Hide all from one merely copied
      // forward at its responsive value.
      const alternate = isUpdater
        ? updater(Object.fromEntries([...knownIds].map(id => [id, previous[id] === false])))
        : undefined;

      // Action columns are derived from the other columns, never a user choice.
      const changes: MRT_VisibilityState = {};
      knownIds.forEach(id => {
        if (ACTIONS_COLUMN_IDS.includes(id)) {
          return;
        }
        const wasVisible = previous[id] !== false;
        const isVisible = next[id] !== false;
        const explicitlySet =
          (!isUpdater && Object.prototype.hasOwnProperty.call(next, id)) ||
          (alternate !== undefined && isVisible === (alternate[id] !== false));
        if (wasVisible !== isVisible || explicitlySet) {
          changes[id] = isVisible;
        }
      });

      if (Object.keys(changes).length === 0) {
        return;
      }

      if (!pendingColumnVisibility.current) {
        queueMicrotask(() => {
          pendingColumnVisibility.current = undefined;
        });
      }
      pendingColumnVisibility.current = { ...previous, ...changes };

      if (!isVisibilityControlled) {
        setLocalColumnVisibility(prev => ({ ...prev, ...changes }));
        return;
      }

      // A complete map replaces the caller's, so carry over how it set the action columns.
      const isActionColumn = ([id]: [string, boolean]) => ACTIONS_COLUMN_IDS.includes(id);
      tableProps.onColumnVisibilityChange?.(
        isUpdater
          ? (old: MRT_VisibilityState) => ({ ...old, ...changes })
          : Object.fromEntries([
              ...Object.entries(baseColumnVisibility).filter(isActionColumn),
              ...Object.entries(next).filter(entry => !isActionColumn(entry)),
            ])
      );
    },
    renderToolbarInternalActions: ({ table: tbl }) => {
      const isSomeRowsSelected =
        tableProps.enableRowSelection && tbl.getSelectedRowModel().rows.length !== 0;
      if (isSomeRowsSelected && tableProps.renderRowSelectionToolbar) {
        return tableProps.renderRowSelectionToolbar({ table: tbl });
      }

      const {
        enableFilters = true,
        enableGlobalFilter = true,
        enableColumnFilters = true,
        enableHiding = true,
        enableColumnOrdering,
        enableColumnPinning,
        enableDensityToggle,
        enableFullScreenToggle,
        columnFilterDisplayMode,
        initialState: initState,
      } = tbl.options;

      return (
        <>
          {enableFilters && enableGlobalFilter && !initState?.showGlobalFilter && (
            <MRT_ToggleGlobalFilterButton table={tbl} />
          )}
          {enableFilters && enableColumnFilters && columnFilterDisplayMode !== 'popover' && (
            <MRT_ToggleFiltersButton table={tbl} />
          )}
          {tableProps.renderAdditionalToolbarActions?.({ table: tbl })}
          {(enableHiding || enableColumnOrdering || enableColumnPinning) && (
            <ColumnVisibilityButton table={tbl} />
          )}
          {enableDensityToggle && <MRT_ToggleDensePaddingButton table={tbl} />}
          {enableFullScreenToggle && <MRT_ToggleFullScreenButton table={tbl} />}
        </>
      );
    },
    initialState: useMemo(
      () => ({
        density: 'compact',
        globalFilter: globalFilter || '',
        ...(tableProps.initialState ?? {}),
      }),
      [tableProps.initialState, globalFilter]
    ),
    state: useMemo(
      () => ({
        ...(tableProps.state ?? {}),
        columnOrder,
        columnVisibility: mergedColumnVisibility,
        pagination: {
          pageIndex: page - 1,
          pageSize: pageSize,
        },
        globalFilter,
        ...(globalFilter ? { showGlobalFilter: true } : {}),
      }),
      [tableProps.state, columnOrder, mergedColumnVisibility, page, pageSize, globalFilter]
    ),
    positionActionsColumn: 'last',
    layoutMode: 'grid',
    // Need to provide our own empty message
    // because default one breaks with our custom layout
    renderEmptyRowsFallback: () => (
      <Box height={60}>
        <Box position="absolute" left={0} right={0} textAlign="center">
          <Empty>{t('No results found')}</Empty>
        </Box>
      </Box>
    ),
    muiSearchTextFieldProps: {
      id: 'table-search-field',
    },
    muiPaginationProps: {
      rowsPerPageOptions: rowsPerPageOptions,
      showFirstButton: false,
      showLastButton: false,
      SelectProps: paginationSelectProps,
    },
    muiTableBodyCellProps: {
      sx: {
        // By default in compact mode text doesn't wrap
        // so we need to override that
        whiteSpace: 'normal',
        width: 'unset',
        minWidth: 'unset',
      },
    },
    muiTopToolbarProps: tableProps.muiTopToolbarProps ?? {
      sx: {
        height: '3.5rem',
        backgroundColor: undefined,
      },
    },
    muiBottomToolbarProps: {
      sx: {
        backgroundColor: undefined,
        boxShadow: undefined,
      },
    },
    muiTableHeadCellProps: {
      sx: {
        width: 'unset',
        minWidth: 'unset',
        '.MuiTableSortLabel-icon': {
          margin: 0,
          width: '14px',
          height: '14px',
          marginTop: '-2px',
        },
        ',MuiTableSortLabel-root': {
          width: 'auto',
        },
      },
    },
    muiSelectCheckboxProps: {
      size: 'small',
      sx: { padding: 0 },
    },
    muiSelectAllCheckboxProps: ({ table: tbl }) => ({
      size: 'small',
      sx: { padding: 0 },
      // MRT's page selection state also counts the rows of collapsed groups and the rest
      // of a group on later pages, which can't be selected here, so the checkbox would never
      // read as checked or clear the rows it selected. Reflect the rows on screen instead.
      ...(tableProps.enableGrouping ? getGroupedSelectAllState(tbl) : {}),
    }),
  });

  useShortcut(
    'TABLE_COLUMN_FILTERS',
    event => {
      event.stopPropagation();
      table.setShowColumnFilters(!table.getState().showColumnFilters);
    },
    {},
    [table]
  );

  // Explicitly visible columns may not fit. Keep their minimum widths inside the
  // existing table scroll container, leaving toolbar layout and normal tables intact.
  const needsHorizontalScroll =
    containerWidth > 0 &&
    tableColumns.filter(col => mergedColumnVisibility[col.id ?? ''] !== false).length *
      DEFAULT_MIN_COLUMN_WIDTH +
      (tableProps.enableRowSelection ? 44 : 0) +
      (tableProps.enableRowActions ? 52 : 0) >
      containerWidth;

  useEffect(() => {
    const actionsHidden = table.getState().columnVisibility?.actions === false;
    if (lastInternalActionsRef.current === actionsHidden) {
      return;
    }
    lastInternalActionsRef.current = actionsHidden;
    setInternalActionVisibility(actionsHidden ? { actions: false } : {});
    if (actionsHidden) {
      table.setColumnVisibility(prev => ({ ...prev, actions: false }));
    }
  }, [table]);

  const gridTemplateColumns = useMemo(() => {
    let preGridTemplateColumns = tableProps.columns
      .filter((it, i) => {
        const id = it.id ?? String(i);
        const isHidden = mergedColumnVisibility?.[id] === false;
        return !isHidden;
      })
      .map(it => {
        const track =
          typeof it.gridTemplate === 'number' ? `${it.gridTemplate}fr` : it.gridTemplate ?? '1fr';
        // Preserve explicit CSS sizing (such as minmax), while flexible and intrinsic
        // tracks need a minimum to produce real overflow rather than crushed cells.
        if (needsHorizontalScroll && /^(\d*\.?\d+fr|auto|min-content|max-content)$/.test(track)) {
          return `minmax(${DEFAULT_MIN_COLUMN_WIDTH}px, ${track})`;
        }
        return track;
      })
      .join(' ');
    if (
      tableProps.enableRowActions &&
      mergedColumnVisibility[MRT_ROW_ACTIONS_COLUMN_ID] !== false
    ) {
      preGridTemplateColumns = `${preGridTemplateColumns} ${
        needsHorizontalScroll ? 'minmax(52px, 0.05fr)' : '0.05fr'
      }`;
    }
    if (tableProps.enableRowSelection) {
      preGridTemplateColumns = `44px ${preGridTemplateColumns}`;
    }

    return preGridTemplateColumns;
  }, [
    tableProps.columns,
    mergedColumnVisibility,
    tableProps.enableRowActions,
    tableProps.enableRowSelection,
    needsHorizontalScroll,
  ]);

  const rows = useMRT_Rows(table);
  const rowIds = useMemo(() => rows.map(r => r.id), [rows]);

  // Handle shift+click range selection
  const handleRowClick = (e: React.MouseEvent, clickedIndex: number) => {
    if (!table || !table.getRowModel || tableProps.enableRowSelection === false) {
      return;
    }

    const target = e.target as HTMLElement | null;
    const shouldHandle =
      !!target &&
      !!target.closest('input[type="checkbox"]') &&
      !target.closest('.MuiSwitch-root, [role="switch"]') &&
      !target.closest('[role="dialog"]');

    if (!shouldHandle) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    if (e.shiftKey && lastSelectedRowIndex !== null) {
      const start = Math.min(lastSelectedRowIndex, clickedIndex);
      const end = Math.max(lastSelectedRowIndex, clickedIndex);

      const newSelected: Record<string, boolean> = {};
      for (let i = start; i <= end; i++) {
        const rowId = rowIds[i];
        if (rowId && !(tableProps.enableGrouping && rows[i]?.getIsGrouped())) {
          newSelected[rowId] = true;
        }
      }

      table.setRowSelection(prev => ({ ...prev, ...newSelected }));
    } else {
      const rowId = rowIds[clickedIndex];
      table.setRowSelection(prev => ({ ...prev, [rowId]: !prev[rowId] }));
      setLastSelectedRowIndex(clickedIndex);
    }
  };

  const emptyMsg = emptyMessage || t('No data to be shown.');
  const isEmpty = !errorMessage && !tableProps.data?.length && !loading;
  const noSearchResults = !errorMessage && !loading && !isEmpty && rows.length === 0;
  const statusMsg =
    errorMessage || (isEmpty ? emptyMsg : noSearchResults ? t('No results found') : '');

  // Defer status text by one render so NVDA always sees a change ('' → message).
  const [announcedStatus, setAnnouncedStatus] = useState<
    | string
    | number
    | true
    | React.ReactElement<any, string | React.JSXElementConstructor<any>>
    | Iterable<React.ReactNode>
  >('');
  useEffect(() => {
    setAnnouncedStatus(statusMsg);
  }, [statusMsg]);

  let content;
  if (!!errorMessage) {
    content = <Empty color="error">{errorMessage}</Empty>;
  } else if (loading) {
    content = <Loader title={t('Loading table data')} />;
  } else if (!tableProps.data?.length) {
    content = (
      <Paper variant="outlined">
        <Empty actions={emptyActions}>{emptyMsg}</Empty>
      </Paper>
    );
  } else {
    const headerGroups = table.getHeaderGroups();

    content = (
      <>
        {(tableProps.enableTopToolbar ?? true) && <MRT_TopToolbar table={table} />}
        <MuiTable
          tabIndex={needsHorizontalScroll ? 0 : undefined}
          sx={{
            display: 'grid',
            border: '1px solid',
            borderColor: theme.palette.tables.head.borderColor,
            borderRadius: 1,
            borderBottom: 'none',
            overflowX: 'auto',
            width: '100%',
            gridTemplateColumns,
          }}
        >
          <TableHead sx={{ display: 'contents' }}>
            <StyledHeadRow>
              {headerGroups[0].headers.map(header => (
                <MemoHeadCell
                  key={header.id}
                  header={header as MRT_Header<Record<string, any>>}
                  table={table as MRT_TableInstance<Record<string, any>>}
                  isFiltered={header.column.getIsFiltered()}
                  sorting={header.column.getIsSorted()}
                  showColumnFilters={table.getState().showColumnFilters}
                  selected={table.getSelectedRowModel().flatRows.length}
                  pageSelection={
                    tableProps.enableGrouping
                      ? rows
                          .map(
                            row =>
                              `${row.id}:${row.getCanSelect() ? 1 : 0}${
                                row.getIsSelected() ? 1 : 0
                              }`
                          )
                          .join('\n')
                      : ''
                  }
                  filterValue={header.column.getFilterValue()}
                />
              ))}
            </StyledHeadRow>
          </TableHead>
          <StyledBody>
            {tableProps.enableGrouping &&
              getContinuedGroupRows(table, rows).map(row => (
                <GroupRow
                  key={`${row.id}-continued`}
                  row={row as MRT_Row<Record<string, any>>}
                  table={table as MRT_TableInstance<Record<string, any>>}
                  isExpanded={row.getIsExpanded()}
                  continued
                />
              ))}
            {rows.map((row, index) =>
              tableProps.enableGrouping && row.getIsGrouped() ? (
                <GroupRow
                  key={row.id}
                  row={row as MRT_Row<Record<string, any>>}
                  table={table as MRT_TableInstance<Record<string, any>>}
                  isExpanded={row.getIsExpanded()}
                />
              ) : (
                <Row
                  key={row.id}
                  rowIndex={index}
                  cells={row.getVisibleCells() as MRT_Cell<Record<string, any>, unknown>[]}
                  table={table as MRT_TableInstance<Record<string, any>>}
                  isSelected={row.getIsSelected()}
                  onRowClick={handleRowClick}
                />
              )
            )}
          </StyledBody>
        </MuiTable>
        {(!hideEmptyBottomToolbar ||
          table.options.enablePagination ||
          table.options.renderBottomToolbarCustomActions ||
          table.getState().isLoading ||
          table.getState().isSaving ||
          table.getState().showProgressBars ||
          table.getState().showAlertBanner ||
          table.getState().showToolbarDropZone ||
          table.getState().grouping?.length ||
          Object.values(table.getState().rowSelection ?? {}).some(Boolean)) && (
          <MRT_BottomToolbar table={table} />
        )}
      </>
    );
  }

  return (
    <Box ref={tableContainerRef} sx={{ width: '100%' }}>
      <Box role="status" aria-live="polite" aria-atomic="true" sx={visuallyHidden}>
        {announcedStatus}
      </Box>
      {content}
    </Box>
  );
}

const MemoHeadCell = memo(
  <RowItem extends Record<string, any>>({
    header,
    table,
  }: {
    table: MRT_TableInstance<RowItem>;
    header: MRT_Header<RowItem>;
    sorting: string | false;
    isFiltered: boolean;
    selected: number;
    /**
     * The rows on screen with whether each can be and is selected, when the select all
     * state depends on them. It changes without the selected count or the row ids, e.g.
     * when a row becomes selectable.
     */
    pageSelection: string;
    showColumnFilters: boolean;
    filterValue: any;
  }) => {
    return (
      <MRT_TableHeadCell
        header={header}
        key={header.id}
        staticColumnIndex={-1}
        table={table}
        sx={theme => ({ borderColor: theme.palette.divider })}
      />
    );
  },
  (a, b) =>
    a.header.column.id === b.header.column.id &&
    a.header.column.columnDef.header === b.header.column.columnDef.header &&
    a.sorting === b.sorting &&
    a.isFiltered === b.isFiltered &&
    a.showColumnFilters === b.showColumnFilters &&
    (a.header.column.id === 'mrt-row-select'
      ? a.selected === b.selected && a.pageSelection === b.pageSelection
      : true) &&
    a.filterValue === b.filterValue
);

/**
 * Select-all state for a grouped table, based on the selectable rows on screen: the rows
 * of expanded groups on the current page.
 */
function getGroupedSelectAllState<RowItem extends Record<string, any>>(
  table: MRT_TableInstance<RowItem>
) {
  const visibleRows = table
    .getRowModel()
    .rows.filter(row => !row.getIsGrouped() && row.getCanSelect());
  const selectedCount = visibleRows.filter(row => row.getIsSelected()).length;
  const checked = visibleRows.length > 0 && selectedCount === visibleRows.length;
  return {
    checked,
    indeterminate: !checked && selectedCount > 0,
  };
}

/**
 * The group headings above the first row of a page that are on an earlier page, outermost
 * first, so a group continuing from the previous page still shows what it is.
 */
function getContinuedGroupRows<RowItem extends Record<string, any>>(
  table: MRT_TableInstance<RowItem>,
  pageRows: MRT_Row<RowItem>[]
): MRT_Row<RowItem>[] {
  const firstRow = pageRows[0];
  if (!firstRow || firstRow.depth === 0) {
    return [];
  }
  const allRows = table.getPrePaginationRowModel().rows;
  const start = allRows.findIndex(row => row.id === firstRow.id);
  const headings: MRT_Row<RowItem>[] = [];
  let depth = firstRow.depth;
  for (let index = start - 1; index >= 0 && depth > 0; index--) {
    const row = allRows[index];
    if (row.getIsGrouped() && row.depth < depth) {
      headings.unshift(row);
      depth = row.depth;
    }
  }
  return headings;
}

/**
 * A full-width row heading a group of rows, with a button to collapse or expand it.
 * The label comes from the grouping column's `GroupedCell`, falling back to its value.
 */
function GroupRow<RowItem extends Record<string, any>>({
  row,
  table,
  isExpanded,
  continued = false,
}: {
  row: MRT_Row<RowItem>;
  table: MRT_TableInstance<RowItem>;
  isExpanded: boolean;
  /** Whether the group started on an earlier page. */
  continued?: boolean;
}) {
  const { t } = useTranslation();
  const column = row.groupingColumnId ? table.getColumn(row.groupingColumnId) : undefined;
  const cell = row.getAllCells().find(it => it.column.id === row.groupingColumnId);
  const GroupedCell = column?.columnDef.GroupedCell;
  const label =
    GroupedCell && column
      ? GroupedCell({ cell: cell as MRT_Cell<RowItem, unknown>, column, row, table })
      : String(row.groupingValue ?? '');
  const count = row.getLeafRows().filter(it => !it.getIsGrouped()).length;

  return (
    <StyledRow data-grouped="true">
      <TableCell
        colSpan={table.getVisibleLeafColumns().length}
        sx={theme => ({
          gridColumn: '1 / -1',
          py: 0.5,
          borderColor: theme.palette.divider,
          background: theme.palette.background.muted,
        })}
      >
        <Button
          color="inherit"
          size="small"
          aria-expanded={isExpanded}
          onClick={row.getToggleExpandedHandler()}
          startIcon={<Icon icon={isExpanded ? 'mdi:chevron-down' : 'mdi:chevron-right'} />}
          sx={{ textTransform: 'none', fontWeight: 'bold' }}
        >
          {label}
          <Typography component="span" variant="body2" color="text.secondary" sx={{ ml: 1 }}>
            ({count})
          </Typography>
          {continued && (
            <Typography component="span" variant="body2" color="text.secondary" sx={{ ml: 1 }}>
              {t('continued')}
            </Typography>
          )}
        </Button>
      </TableCell>
    </StyledRow>
  );
}

const Row = memo(
  <RowItem extends Record<string, any>>({
    cells,
    table,
    isSelected,
    onRowClick,
    rowIndex,
  }: {
    table: MRT_TableInstance<RowItem>;
    cells: MRT_Cell<RowItem, unknown>[];
    isSelected: boolean;
    onRowClick?: (e: React.MouseEvent, rowIndex: number) => void;
    rowIndex: number;
  }) => (
    <StyledRow data-selected={isSelected} onClickCapture={e => onRowClick?.(e, rowIndex)}>
      {cells.map(cell => (
        <MemoCell
          cell={cell as MRT_Cell<Record<string, any>, unknown>}
          table={table as MRT_TableInstance<Record<string, any>>}
          key={cell.id}
          isRowSelected={cell.row.getIsSelected()}
          canSelect={cell.row.getCanSelect()}
        />
      ))}
    </StyledRow>
  )
);

const MemoCell = memo(
  <RowItem extends Record<string, any>>({
    cell,
    table,
  }: {
    cell: MRT_Cell<RowItem, unknown>;
    table: MRT_TableInstance<RowItem>;
    isRowSelected: boolean;
    canSelect?: boolean;
  }) => {
    const column = cell.column.columnDef as TableColumn<any, unknown>;
    return (
      <MRT_TableBodyCell
        staticRowIndex={-1}
        cell={cell}
        table={table}
        rowRef={{ current: null }}
        sx={theme =>
          ({
            whiteSpace: 'normal',
            width: 'unset',
            minWidth: 'unset',
            wordBreak: column.gridTemplate === 'min-content' ? 'normal' : 'break-word',
            borderColor: theme.palette.divider,
            ...(column.muiTableBodyCellProps as TableCellProps)?.sx,
          } as any)
        }
      />
    );
  },
  (a, b) =>
    a.cell.getValue() === b.cell.getValue() &&
    a.cell.row.original === b.cell.row.original &&
    (a.cell.column.id === 'mrt-row-select' && b.cell.column.id === 'mrt-row-select'
      ? a.canSelect === b.canSelect && a.isRowSelected === b.isRowSelected
      : true)
);
