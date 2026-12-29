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
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import { useTheme } from '@mui/material/styles';
import { TableCellProps } from '@mui/material/TableCell';
import {
  MRT_Cell,
  MRT_FilterFns,
  MRT_Row,
  MRT_SortingFn,
  MRT_SortingState,
  MRT_TableInstance,
  MRT_VisibilityState,
} from 'material-react-table';
import React, {
  ComponentProps,
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { loadTableSettings, storeTableSettings } from '../../../helpers/tableSettings';
import { useSelectedClusters } from '../../../lib/k8s';
import { ApiError } from '../../../lib/k8s/api/v2/ApiError';
import { KubeObject } from '../../../lib/k8s/KubeObject';
import { KubeObjectClass } from '../../../lib/k8s/KubeObject';
import { getListSnapshotCompleteness } from '../../../lib/queryClient';
import { useFilterFunc } from '../../../lib/util';
import { DefaultHeaderAction, RowAction } from '../../../redux/actionButtonsSlice';
import { useNamespaces } from '../../../redux/filterSlice';
import { HeadlampEventType, useEventCallback } from '../../../redux/headlampEventSlice';
import { useTypedSelector } from '../../../redux/hooks';
import { useSettings } from '../../App/Settings/hook';
import { ClusterGroupErrorMessage } from '../../cluster/ClusterGroupErrorMessage';
import { useLocalStorageState } from '../../globalSearch/useLocalStorageState';
import { DateLabel } from '../Label';
import Link from '../Link';
import Table, { TableColumn } from '../Table';
import { getA8RMetadata } from './A8RInfo';
import CopyableCell from './CopyableCell';
import DeleteButton from './DeleteButton';
import DownloadButton from './DownloadButton';
import EditButton from './EditButton';
import { getResourceRowId } from './getResourceRowId';
import { hasCompleteListSnapshot } from './hasListSnapshot';
import {
  getResourceActions,
  PluginResourceAction,
  useResourceActionProviders,
} from './PluginResourceActions';
import ResourceTableMultiActions from './ResourceTableMultiActions';
import { RestartButton } from './RestartButton';
import ScaleButton from './ScaleButton';
import { useIdentityFilteredItems } from './useIdentityFilteredItems';
import ViewButton from './ViewButton';

export type ResourceTableColumn<RowItem> = {
  /** Unique id for the column, not required but recommended */
  id?: string;
  /** Show or hide the column @default true */
  show?: boolean;
  /** Label of the column that will be shown in the header */
  label: string;
  cellProps?: TableCellProps & {
    [propName: string]: any;
  };
  /**
   * By default the column will be sorted by the value provided in the getter
   * but you can provide your own sorting function here
   *
   * @default true
   **/
  sort?: boolean | ((a: RowItem, b: RowItem) => number);
  /**
   * Sort descending on the first click. By default only columns whose values are numbers do.
   */
  sortDescFirst?: boolean;
  /** Change how filtering behaves, by default it will just search the text value */
  filterVariant?: TableColumn<any>['filterVariant'];
  disableFiltering?: boolean;
  /**
   * Column width in the grid template format
   * Number values will be converted to "fr"
   * @example
   * 1
   * "1.5fr"
   * "min-content"
   */
  gridTemplate?: string | number;
  /** Options for the select filter */
  filterSelectOptions?: TableColumn<any>['filterSelectOptions'];
  /** Custom faceted unique-value extractor for select / multi-select column filters */
  getUniqueValues?: TableColumn<any>['getUniqueValues'];
  /** Custom column filter function */
  filterFn?: TableColumn<any>['filterFn'];
} & (
  | {
      /** To render a simple value provide property name of the item */
      datum: keyof RowItem;
      render?: never;
      getValue?: never;
      copyable?: never;
    }
  | {
      datum?: never;
      /** How to render a cell */
      render?: (item: RowItem) => ReactNode;
      /** Plain value for filtering and sorting. This is going to be displayed unless render property is defined */
      getValue: (item: RowItem) => string | number | null | undefined;
      /**
       * If true, adds a copy-to-clipboard button that appears on hover.
       * The value from getValue() will be copied when clicked.
       * @default false
       */
      copyable?: boolean;
    }
  | {
      datum?: never;
      render?: never;
      /** @deprecated please use getValue and render (optional, if you need custom renderer) */
      getter: (item: RowItem) => any;
      copyable?: never;
    }
);

export type ColumnType = 'age' | 'name' | 'namespace' | 'type' | 'kind' | 'cluster' | 'labels';

/**
 * Default column ID to use for sorting when no explicit default is provided.
 */
const DEFAULT_SORT_COLUMN_ID = 'age';

/**
 * Maximum length for generated table IDs to avoid overly long localStorage keys.
 */
const MAX_TABLE_ID_LENGTH = 50;

/** What a table asked to list from no cluster shows, kept stable across renders. */
const NOTHING_LISTED = { items: [], errors: null, watchErrors: undefined };

export interface ResourceTableProps<RowItem> {
  /** The columns to be rendered, like used in Table, or by name. */
  columns: (ResourceTableColumn<RowItem> | ColumnType)[];
  /** Show or hide row actions @default false*/
  enableRowActions?: boolean;
  /** Show or hide row selections and actions @default false*/
  enableRowSelection?: boolean;
  actions?: null | RowAction[];
  /** Provide a list of columns that won't be shown and cannot be turned on */
  hideColumns?: string[] | null;
  /** ID for the table. Will be used by plugins to identify this table.
   * Official tables in Headlamp will have the 'headlamp-' prefix for their IDs which is followed by the resource's plural name or the section in Headlamp the table is in.
   * Plugins should use their own prefix when creating tables, to avoid any clashes.
   */
  id?: string;
  /** Deny plugins to process this table's columns. */
  noProcessing?: boolean;
  /** The callback for when the columns chooser is closed. */
  onColumnChooserClose?: () => void;
  /** Specify initial sorting of the table, provide id of the column you want the table to be sorted by and direction */
  defaultSortingColumn?: { id: string; desc: boolean };
  /** Apply a global search filter by default. Table will use all columns to search */
  defaultGlobalFilter?: string;
  /** Rows data */
  data: Array<RowItem> | null;
  /** Filter out rows from the table */
  filterFunction?: (item: RowItem) => boolean;
  /**
   * Structured search: return a boolean to decide the row outright (skipping fuzzy matching),
   * or undefined to fall back to the default search.
   */
  searchFilter?: (item: RowItem, search: string) => boolean | undefined;
  /**
   * When true, the table's default row filtering ignores the global namespace
   * filter, so a stale/unrelated namespace selection elsewhere in the app can't
   * hide this table's rows. Textual/search filtering is unaffected. Has no effect
   * on cluster-scoped rows (items without metadata.namespace), and is ignored if
   * a custom filterFunction is provided.
   */
  noNamespaceFilter?: boolean;
  /** Display an error message. Table will be hidden even if data is present */
  errorMessage?: string | null;
  /** Display an errors */
  errors?: ApiError[] | null;
  /** Whether the displayed rows came from a complete LIST snapshot. */
  hasCompleteSnapshot?: boolean;
  /** Warnings about live updates for listed resources. */
  watchErrors?: ApiError[];
  /** State of the Table (page, rows per page) is reflected in the url */
  reflectInURL?: string | boolean;
  /**
   * Optional quick-action controls (e.g. "Refresh", "Create <Kind>") shown
   * below the empty message when the table has no data. Pass `null` to
   * explicitly suppress the default that `ResourceListView` provides.
   */
  emptyActions?: ReactNode;
}

export interface ResourceTableFromResourceClassProps<KubeClass extends KubeObjectClass>
  extends Omit<ResourceTableProps<InstanceType<KubeClass>>, 'data'> {
  resourceClass: KubeClass;
  namespaces?: string[];
  /**
   * The clusters to list from. Defaults to every selected cluster; a resource
   * served by only some of them passes the subset that serves it, so the others
   * are not queried. An empty list queries no cluster and shows an empty table.
   */
  clusters?: string[];
}

export default function ResourceTable<KubeClass extends KubeObjectClass>(
  props:
    | ResourceTableFromResourceClassProps<KubeClass>
    | ResourceTableProps<InstanceType<KubeClass>>
) {
  if (!!(props as ResourceTableFromResourceClassProps<KubeClass>).resourceClass) {
    const { resourceClass, ...otherProps } =
      props as ResourceTableFromResourceClassProps<KubeClass>;
    return <TableFromResourceClass resourceClass={resourceClass!} {...otherProps} />;
  }

  const directProps = props as ResourceTableProps<InstanceType<KubeClass>>;
  const snapshotComplete =
    directProps.hasCompleteSnapshot ??
    (Array.isArray(directProps.data) ? getListSnapshotCompleteness(directProps.data) : undefined);
  const errorMessage =
    directProps.errorMessage ??
    (snapshotComplete === false && directProps.data?.length === 0 && directProps.errors?.length
      ? directProps.errors[0].message
      : undefined);

  return <ResourceTableContent {...directProps} errorMessage={errorMessage} />;
}

function TableFromResourceClass<KubeClass extends KubeObjectClass>(
  props: ResourceTableFromResourceClassProps<KubeClass>
) {
  const { resourceClass, id, clusters, watchErrors: providedWatchErrors, ...otherProps } = props;
  const selectedNamespaces = useNamespaces();
  const listed = resourceClass.useList({
    namespace: props.namespaces ?? selectedNamespaces,
    clusters,
  });
  const { items, errors, watchErrors } = clusters?.length === 0 ? NOTHING_LISTED : listed;
  const hasSnapshot = clusters?.length === 0 || hasCompleteListSnapshot(listed) || !!items?.length;
  const errorMessage =
    otherProps.errorMessage ??
    (!hasSnapshot && errors?.length ? resourceClass.getErrorMessage(errors[0]) : undefined);

  // throttle the update of the table to once per second
  const throttledItems = useThrottle(items, 1000);
  const currentItems = useIdentityFilteredItems<InstanceType<KubeClass>>(throttledItems);
  const dispatchHeadlampEvent = useEventCallback(HeadlampEventType.LIST_VIEW);
  const dispatchHeadlampEventRef = useRef(dispatchHeadlampEvent);

  useEffect(() => {
    dispatchHeadlampEventRef.current = dispatchHeadlampEvent;
  }, [dispatchHeadlampEvent]);

  useEffect(() => {
    dispatchHeadlampEventRef.current({
      resources: items ?? [],
      resourceKind: resourceClass.className,
      error: errors?.[0] || undefined,
    });
  }, [errors, items, resourceClass.className]);

  return (
    <ResourceTableContent
      errors={errors}
      id={id || `headlamp-${resourceClass.pluralName}`}
      {...otherProps}
      errorMessage={errorMessage}
      watchErrors={[...(watchErrors ?? []), ...(providedWatchErrors ?? [])]}
      data={currentItems}
    />
  );
}

/**
 * Here we figure out which columns are visible and not visible
 * We can control it using show property in the columns prop {@link ResourceTableColumn}
 * And when user manually changes visibility it is saved to localStorage
 */
function initColumnVisibilityState(columns: ResourceTableProps<any>['columns'], tableId?: string) {
  const visibility: Record<string, boolean> = {};

  // Apply default visibility we got from the props
  columns.forEach((col, index) => {
    // Labels column is hidden by default
    if (col === 'labels') {
      visibility[col] = false;
    }
    if (typeof col === 'string') return;

    if (col.show === false) {
      visibility[col.id ?? String(index)] = false;
    }
  });

  // Load and apply persisted settings from local storage
  if (tableId) {
    const localTableSettins = loadTableSettings(tableId);
    localTableSettins.forEach(({ id, show }) => (visibility[id] = show));
  }

  return visibility;
}

// By default MRT passes row object to the sorting function but we only need the original item
function sortingFn(sortFn?: (a: any, b: any) => number): MRT_SortingFn<any> | undefined {
  if (!sortFn) return undefined;

  return (a: any, b: any) => sortFn(a.original, b.original);
}

/**
 * Returns a throttled version of the input value.
 *
 * @param value - The value to be throttled.
 * @param interval - The interval in milliseconds to throttle the value.
 * @returns The throttled value.
 */
export function useThrottle(value: any, interval = 1000): any {
  const [throttledValue, setThrottledValue] = useState(value);
  const lastEffected = useRef<number | null>(null);

  // Ensure we don't throttle holding the loading null or undefined value before
  // real data comes in. Otherwise we could wait up to interval milliseconds
  // before we update the throttled value.
  //
  //   numEffected == 0,  null, or undefined whilst loading.
  //   numEffected == 1,  real data.
  const numEffected = useRef(0);

  useEffect(() => {
    const now = Date.now();

    if (lastEffected.current === null) {
      lastEffected.current = now;
    }

    const remainingTime = lastEffected.current + interval - now;

    if (remainingTime <= 0 || numEffected.current < 2) {
      numEffected.current = numEffected.current + 1;
      lastEffected.current = now;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setThrottledValue(value);
    } else {
      const id = window.setTimeout(() => {
        lastEffected.current = Date.now();
        setThrottledValue(value);
      }, remainingTime);

      return () => window.clearTimeout(id);
    }
  }, [value, interval]);

  return throttledValue;
}

function ResourceTableContent<RowItem extends KubeObject>(props: ResourceTableProps<RowItem>) {
  const {
    columns,
    defaultSortingColumn,
    id,
    noProcessing = false,
    hideColumns = [],
    filterFunction,
    searchFilter,
    noNamespaceFilter,
    errorMessage,
    reflectInURL,
    data,
    defaultGlobalFilter,
    actions,
    enableRowActions = false,
    enableRowSelection = false,
    errors,
    watchErrors,
    emptyActions,
  } = props;
  const { t } = useTranslation(['glossary', 'translation']);
  const theme = useTheme();
  const storeRowsPerPageOptions = useSettings('tableRowsPerPageOptions');
  const clusters = useSelectedClusters();
  const tableProcessors = useTypedSelector(state => state.resourceTable.tableColumnsProcessors);
  const resourceActionProviders = useResourceActionProviders();
  const defaultFilterFunc = useFilterFunc(undefined, noNamespaceFilter);
  const [columnVisibility, setColumnVisibility] = useState(() =>
    initColumnVisibilityState(columns, id)
  );
  // Row menus unmount when dismissed or paginated away, so in-flight plugin actions are tracked
  // here, keyed by cluster, resource identity and action id.
  const [pendingPluginActions, setPendingPluginActions] = useState<ReadonlySet<string>>(new Set());

  // Generate a stable table ID for sorting state persistence
  // This ensures each table has unique sorting state even without explicit id
  const tableId = useMemo(() => {
    if (id) return id;

    // Create a stable fallback ID based on component props
    const columnIds = columns
      .map((col, index) => {
        if (typeof col === 'string') return col;
        return col.id || col.label || `col-${index}`;
      })
      .join('-');

    return `table-${columnIds.slice(0, MAX_TABLE_ID_LENGTH)}`; // Limit length to avoid overly long keys
  }, [id, columns]);

  const [sorting, setSorting] = useLocalStorageState<MRT_SortingState>(
    `table_sorting.${tableId}`,
    // Initial sorting state
    defaultSortingColumn
      ? // If default sorting column is provided, use that
        [defaultSortingColumn]
      : // Otherwise fallback to age column, if it exists
      columns.find(it => typeof it === 'string' && it === DEFAULT_SORT_COLUMN_ID)
      ? [{ id: DEFAULT_SORT_COLUMN_ID, desc: false }]
      : []
  );

  // Determine if any item in the current dataset carries a8r.io/owner
  const hasA8rOwner = useMemo(
    () => (data ?? []).some(item => !!item?.metadata?.annotations?.['a8r.io/owner']),
    [data]
  );

  const columnsWithA8rOwner = useMemo<ResourceTableProps<RowItem>['columns']>(() => {
    if (!hasA8rOwner) return columns;
    const alreadyDefined = columns.some(
      c => typeof c !== 'string' && (c as ResourceTableColumn<RowItem>).id === 'a8r-owner'
    );
    if (alreadyDefined) return columns;

    const standardOrder = ['cluster', 'namespace', 'name'] as const;
    let insertAt = 1;
    for (const sc of standardOrder) {
      const idx = columns.findIndex(c => c === sc);
      if (idx !== -1) {
        insertAt = idx + 1;
        break;
      }
    }

    const ownerCol: ResourceTableColumn<RowItem> = {
      id: 'a8r-owner',
      label: t('Owner'),
      gridTemplate: 'auto',
      getValue: item => item?.metadata?.annotations?.['a8r.io/owner'] ?? '-',
    };
    return [...columns.slice(0, insertAt), ownerCol, ...columns.slice(insertAt)];
  }, [columns, hasA8rOwner, t]);

  const [allColumns] = useMemo(() => {
    let processedColumns = columnsWithA8rOwner;

    if (!noProcessing) {
      tableProcessors.forEach(processorInfo => {
        console.debug('Processing columns with processor: ', processorInfo.id, '...');
        processedColumns =
          processorInfo.processor({ id: id || '', columns: processedColumns }) || [];
      });
    }
    function removeClusterColIfNeeded(cols: typeof columns) {
      return cols.filter(col => clusters.length > 1 || col !== 'cluster');
    }

    const allColumns = removeClusterColIfNeeded(processedColumns)
      .map((col, index): TableColumn<RowItem> => {
        const indexId = String(index);

        if (typeof col !== 'string') {
          const column = col as ResourceTableColumn<RowItem>;

          const sort = column.sort ?? true;

          const mrtColumn: TableColumn<RowItem> = {
            id: column.id ?? indexId,
            header: column.label,
            filterVariant: column.filterVariant,
            enableMultiSort: !!sort,
            enableSorting: !!sort,
            sortDescFirst: column.sortDescFirst,
            enableColumnFilter: !column.disableFiltering,
            muiTableBodyCellProps: {
              ...column.cellProps,
              // Make sure column don't override width, it'll mess up the layout
              // the layout is controlled only through the gridTemplate property
              sx: { ...(column.cellProps?.sx ?? {}), width: 'unset', minWidth: 'unset' },
            },
            gridTemplate: column.gridTemplate ?? 1,
            filterSelectOptions: column.filterSelectOptions,
            ...(column.getUniqueValues ? { getUniqueValues: column.getUniqueValues } : {}),
            ...(column.filterFn ? { filterFn: column.filterFn } : {}),
          };

          if ('getValue' in column) {
            mrtColumn.accessorFn = item => column.getValue?.(item) ?? '';
          } else if ('getter' in column) {
            mrtColumn.accessorFn = column.getter;
          } else {
            mrtColumn.accessorFn = (item: RowItem) => item[column.datum];
          }
          if ('render' in column && 'getValue' in column) {
            const renderFn = column.render;
            if (column.copyable) {
              mrtColumn.Cell = ({
                row,
                cell,
              }: {
                row: MRT_Row<RowItem>;
                cell: MRT_Cell<RowItem>;
              }) => {
                const value = String(cell.getValue<string | number | null | undefined>() ?? '');
                return (
                  <CopyableCell value={value}>{renderFn?.(row.original) ?? null}</CopyableCell>
                );
              };
            } else {
              mrtColumn.Cell = ({ row }: { row: MRT_Row<RowItem> }) =>
                renderFn?.(row.original) ?? null;
            }
          } else if ('render' in column) {
            mrtColumn.Cell = ({ row }: { row: MRT_Row<RowItem> }) =>
              column.render?.(row.original) ?? null;
          } else if (column.copyable && 'getValue' in column) {
            mrtColumn.Cell = ({ cell }: { cell: MRT_Cell<RowItem> }) => {
              const value = String(cell.getValue<string | number | null | undefined>() ?? '');
              return <CopyableCell value={value}>{value}</CopyableCell>;
            };
          }
          if (sort && typeof sort === 'function') {
            mrtColumn.sortingFn = sortingFn(sort);
          }

          return mrtColumn;
        }

        switch (col) {
          case 'name':
            return {
              id: 'name',
              header: t('translation|Name'),
              gridTemplate: 'auto',
              accessorFn: (item: RowItem) => item.metadata.name,
              Cell: ({ row }: { row: MRT_Row<RowItem> }) =>
                row.original && <Link kubeObject={row.original} />,
            };
          case 'age':
            return {
              id: 'age',
              header: t('translation|Age'),
              gridTemplate: 'min-content',
              responsivePriority: 1,
              // Some rows (e.g. a namespace placeholder shown when its
              // per-name GET was denied) have no known creationTimestamp.
              // Sort them as null rather than computing -new Date(undefined)
              // .getTime(), which is NaN and breaks sorting.
              accessorFn: (item: RowItem) =>
                item.metadata.creationTimestamp
                  ? -new Date(item.metadata.creationTimestamp).getTime()
                  : null,
              enableColumnFilter: false,
              muiTableBodyCellProps: {
                align: 'right',
              },
              Cell: ({ row }: { row: MRT_Row<RowItem> }) => {
                if (!row.original) {
                  return null;
                }
                if (!row.original.metadata.creationTimestamp) {
                  return <>{t('translation|Unknown')}</>;
                }
                return (
                  <DateLabel
                    date={row.original.metadata.creationTimestamp}
                    format="mini"
                    iconProps={{ color: theme.palette.text.primary }}
                  />
                );
              },
            };

          case 'labels':
            return {
              id: 'labels',
              header: t('translation|Labels'),
              gridTemplate: 'min-content',
              responsivePriority: -2,
              accessorFn: (item: RowItem) =>
                item.metadata.labels
                  ? Object.entries(item.metadata.labels)
                      .map(([key, value]) => key + '=' + value)
                      .join(', ')
                  : '',
            };
          case 'namespace':
            return {
              id: 'namespace',
              header: t('glossary|Namespace'),
              gridTemplate: 'auto',
              responsivePriority: -2,
              accessorFn: (item: RowItem) => item.getNamespace() ?? '-',
              filterVariant: 'multi-select',
              Cell: ({ row }: { row: MRT_Row<RowItem> }) =>
                row.original?.getNamespace() ? (
                  <Link
                    routeName="namespace"
                    params={{
                      name: row.original.getNamespace(),
                    }}
                    activeCluster={row.original.cluster}
                  >
                    {row.original.getNamespace()}
                  </Link>
                ) : (
                  ''
                ),
            };
          case 'cluster':
            return {
              id: 'cluster',
              header: t('glossary|Cluster'),
              gridTemplate: 'min-content',
              responsivePriority: -1,
              Cell: ({ row }: { row: MRT_Row<RowItem> }) => (
                <Box sx={{ whiteSpace: 'nowrap' }}>{row.original.cluster}</Box>
              ),
              accessorFn: (resource: KubeObject) => resource.cluster,
            };
          case 'type':
          case 'kind':
            return {
              id: 'kind',
              header: t('translation|Kind'),
              accessorFn: (resource: RowItem) => String(resource?.kind),
              filterVariant: 'multi-select',
              gridTemplate: 'min-content',
              responsivePriority: -1,
            };
          default:
            throw new Error(`Unknown column: ${col}`);
        }
      })
      .filter(col => !hideColumns?.includes(col.id ?? '')) as Array<
      TableColumn<RowItem> & { gridTemplate?: string | number }
    >;

    return [allColumns];
  }, [columnsWithA8rOwner, clusters, hideColumns, id, noProcessing, tableProcessors, t, theme]);

  const defaultActions = useMemo<RowAction[]>(
    () => [
      {
        id: DefaultHeaderAction.RESTART,
        action: ({ item }) => <RestartButton item={item} buttonStyle="menu" key="restart" />,
      },
      {
        id: DefaultHeaderAction.SCALE,
        action: ({ item }) => <ScaleButton item={item} buttonStyle="menu" key="scale" />,
      },
      {
        id: DefaultHeaderAction.EDIT,
        action: ({ item, closeMenu }) => (
          <EditButton item={item} buttonStyle="menu" afterConfirm={closeMenu} key="edit" />
        ),
      },
      {
        id: DefaultHeaderAction.DOWNLOAD,
        action: ({ item }) => <DownloadButton item={item} buttonStyle="menu" key="download" />,
      },
      {
        id: DefaultHeaderAction.VIEW,
        action: ({ item }) => <ViewButton item={item} buttonStyle="menu" key="view" />,
      },
      {
        id: DefaultHeaderAction.DELETE,
        action: ({ item, closeMenu }) => (
          <DeleteButton item={item} buttonStyle="menu" afterConfirm={closeMenu} key="delete" />
        ),
      },
    ],
    []
  );

  const a8rAction = useMemo<RowAction>(
    () => ({
      id: 'a8r-actions',
      action: ({ item, closeMenu }: { item: RowItem; closeMenu: () => void }) => {
        const annotations = item?.metadata?.annotations ?? {};
        const metadata = getA8RMetadata(annotations).filter(m => m.isLink);
        if (metadata.length === 0) return null;
        return (
          <React.Fragment key="a8r-actions">
            {metadata.map(meta => (
              <MenuItem
                key={meta.key}
                onClick={() => {
                  window.open(meta.value, '_blank', 'noopener,noreferrer');
                  closeMenu();
                }}
              >
                <ListItemIcon>
                  <Icon icon={meta.icon} width="20" />
                </ListItemIcon>
                <ListItemText>{t(meta.labelKey, { ns: ['glossary', 'translation'] })}</ListItemText>
              </MenuItem>
            ))}
          </React.Fragment>
        );
      },
    }),
    [t]
  );

  const actionsProcessed = useMemo<RowAction[]>(
    () => [...(actions ?? []), a8rAction, ...defaultActions],
    [actions, a8rAction, defaultActions]
  );

  const renderRowActionMenuItems = useMemo(() => {
    if (actionsProcessed.length === 0) {
      return undefined;
    }
    return ({ closeMenu, row }: { closeMenu: () => void; row: MRT_Row<RowItem> }) => {
      const pluginActions = getResourceActions(row.original, resourceActionProviders).map(
        action => {
          const pendingKey = JSON.stringify([
            row.original.cluster ?? '',
            getResourceRowId(row.original, row.index),
            action.id,
          ]);
          return (
            <PluginResourceAction
              key={action.id}
              resource={row.original}
              definition={action}
              buttonStyle="menu"
              closeMenu={closeMenu}
              pendingState={{
                pending: pendingPluginActions.has(pendingKey),
                setPending: pending =>
                  setPendingPluginActions(previous => {
                    const next = new Set(previous);
                    if (pending) next.add(pendingKey);
                    else next.delete(pendingKey);
                    return next;
                  }),
              }}
            />
          );
        }
      );
      return [
        ...pluginActions,
        ...actionsProcessed.map(action => {
          if (action.action === undefined || action.action === null) {
            return <MenuItem key={action.id || 'empty'} />;
          }
          return action.action({ item: row.original, closeMenu });
        }),
      ];
    };
  }, [actionsProcessed, resourceActionProviders, pendingPluginActions]);

  const wrappedEnableRowSelection = useMemo(() => {
    if (import.meta.env.REACT_APP_HEADLAMP_ENABLE_ROW_SELECTION === 'false') {
      return false;
    }
    return enableRowSelection;
  }, [enableRowSelection]);

  const renderRowSelectionToolbar = useMemo(() => {
    if (!wrappedEnableRowSelection) {
      return undefined;
    }
    return ({ table }: { table: MRT_TableInstance<RowItem> }) => (
      <ResourceTableMultiActions table={table} />
    );
  }, [wrappedEnableRowSelection]);

  function onColumnsVisibilityChange(
    updater: MRT_VisibilityState | ((old: MRT_VisibilityState) => MRT_VisibilityState)
  ): void {
    setColumnVisibility(oldCols => {
      const newCols = typeof updater === 'function' ? updater(oldCols) : updater;

      if (!!id) {
        const colsToStore = Object.entries(newCols).map(([id, show]) => ({
          id,
          show: (show ?? true) as boolean,
        }));
        storeTableSettings(id, colsToStore);
      }

      return newCols;
    });
  }

  const initialState: ComponentProps<typeof Table<RowItem>>['initialState'] = {};

  if (defaultGlobalFilter) {
    initialState.globalFilter = defaultGlobalFilter;
    initialState.showGlobalFilter = true;
  }

  const handleSortingChange = useCallback(
    (updaterOrValue: MRT_SortingState | ((old: MRT_SortingState) => MRT_SortingState)) => {
      setSorting(old => {
        if (typeof updaterOrValue === 'function') {
          return updaterOrValue(old);
        }
        return updaterOrValue;
      });
    },
    [setSorting]
  );

  const filterFunc = filterFunction ?? defaultFilterFunc;

  // Faceted values build a unique-value map per column across the full dataset.
  // On large clusters this is the dominant cause of OOM crashes, so we disable it once the
  // dataset exceeds a threshold. Table then fills the select filters from a bounded walk of
  // the dropdown columns alone, which keeps those filters usable without the full map.
  const enableFacetedValues = (data?.length ?? 0) <= 500;

  return (
    <>
      <ClusterGroupErrorMessage errors={errors} watchErrors={watchErrors} />
      <Table<RowItem>
        enableFullScreenToggle={false}
        enableFacetedValues={enableFacetedValues}
        enableRowSelection={wrappedEnableRowSelection}
        renderRowSelectionToolbar={renderRowSelectionToolbar}
        errorMessage={errorMessage}
        columns={allColumns as TableColumn<RowItem>[]}
        data={(data ?? []) as Array<RowItem>}
        loading={data === null}
        initialState={initialState}
        rowsPerPage={storeRowsPerPageOptions}
        state={{
          columnVisibility,
          sorting,
        }}
        reflectInURL={reflectInURL}
        onColumnVisibilityChange={onColumnsVisibilityChange}
        onSortingChange={handleSortingChange}
        enableRowActions={enableRowActions}
        renderRowActionMenuItems={renderRowActionMenuItems}
        filterFns={{
          kubeObjectSearch: (row, id, filterValue) => {
            const searchFilterResult = searchFilter?.(row.original, filterValue);
            if (searchFilterResult !== undefined) {
              return searchFilterResult;
            }
            const customFilterResult = filterFunc(row.original, filterValue);
            const fuzzyColumnsResult = MRT_FilterFns.contains(row, id, filterValue);
            return customFilterResult || fuzzyColumnsResult;
          },
        }}
        globalFilterFn="kubeObjectSearch"
        filterFunction={filterFunc}
        getRowId={getResourceRowId}
        emptyActions={errorMessage || (errors && errors.length) ? undefined : emptyActions}
      />
    </>
  );
}
