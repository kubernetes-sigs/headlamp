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

import FormControlLabel from '@mui/material/FormControlLabel';
import Grid from '@mui/material/Grid';
import { Theme } from '@mui/material/styles';
import Switch from '@mui/material/Switch';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';
import Event from '../../lib/k8s/event';
import Node from '../../lib/k8s/node';
import Pod from '../../lib/k8s/pod';
import { useFilterFunc } from '../../lib/util';
import { useNamespaces } from '../../redux/filterSlice';
import { useTypedSelector } from '../../redux/hooks';
import { OverviewChart } from '../../redux/overviewChartsSlice';
import EventsLifetimeInfo from '../common/EventsLifetimeInfo';
import { DateLabel } from '../common/Label';
import { StatusLabel } from '../common/Label';
import Link from '../common/Link';
import { PageGrid } from '../common/Resource';
import ResourceListView from '../common/Resource/ResourceListView';
import { SectionBox } from '../common/SectionBox';
import ShowHideLabel from '../common/ShowHideLabel';
import { LightTooltip } from '../common/Tooltip';
import {
  CpuCircularChart,
  MemoryCircularChart,
  NodesStatusCircleChart,
  PodsStatusCircleChart,
} from './Charts';
import { ClusterGroupErrorMessage } from './ClusterGroupErrorMessage';

const OVERVIEW_REFETCH_INTERVAL_MS = 60_000;

/**
 * Data for the default overview charts, provided by Overview.
 *
 * The default chart components below are module-level functions so their
 * identity is stable across renders. Defining them inline in Overview made
 * React unmount and remount every chart on each re-render, tearing down any
 * requests and watches inside them.
 */
interface OverviewChartData {
  nodes: React.ComponentProps<typeof NodesStatusCircleChart>['items'];
  pods: React.ComponentProps<typeof NodesStatusCircleChart>['pods'];
  podsLoaded: boolean;
  nodeMetrics: React.ComponentProps<typeof CpuCircularChart>['itemsMetrics'];
  metricsError: React.ComponentProps<typeof CpuCircularChart>['metricsError'];
  noMetrics: boolean;
}

const overviewChartDataContext = React.createContext<OverviewChartData | null>(null);

function CpuOverviewChart() {
  const data = React.useContext(overviewChartDataContext);
  if (!data) {
    return null;
  }
  return (
    <CpuCircularChart
      items={data.nodes}
      itemsMetrics={data.nodeMetrics}
      noMetrics={data.noMetrics}
      metricsError={data.metricsError}
    />
  );
}

function MemoryOverviewChart() {
  const data = React.useContext(overviewChartDataContext);
  if (!data) {
    return null;
  }
  return (
    <MemoryCircularChart
      items={data.nodes}
      itemsMetrics={data.nodeMetrics}
      noMetrics={data.noMetrics}
      metricsError={data.metricsError}
    />
  );
}

function PodsOverviewChart() {
  const data = React.useContext(overviewChartDataContext);
  if (!data) {
    return null;
  }
  return <PodsStatusCircleChart items={data.pods ?? null} />;
}

function NodesOverviewChart() {
  const data = React.useContext(overviewChartDataContext);
  if (!data) {
    return null;
  }
  return (
    <NodesStatusCircleChart items={data.nodes} pods={data.pods} podsLoaded={data.podsLoaded} />
  );
}

// Each component returns an element, so a processor can still call it directly.
const defaultOverviewCharts: OverviewChart[] = [
  { id: 'cpu', component: () => <CpuOverviewChart /> },
  { id: 'memory', component: () => <MemoryOverviewChart /> },
  { id: 'pods', component: () => <PodsOverviewChart /> },
  { id: 'nodes', component: () => <NodesOverviewChart /> },
];

export default function Overview() {
  const { t } = useTranslation(['translation']);
  // The overview only needs periodic snapshots for aggregate charts. Avoid long-lived
  // watches here because large clusters can stream enough events to exhaust the tab.
  const podsQuery = Pod.useList({ refetchInterval: OVERVIEW_REFETCH_INTERVAL_MS });
  const [pods] = podsQuery;
  const [nodes] = Node.useList({ refetchInterval: OVERVIEW_REFETCH_INTERVAL_MS });
  const [nodeMetrics, metricsError] = Node.useMetrics();
  const chartProcessors = useTypedSelector(state => state.overviewCharts.processors);

  const noPermissions = metricsError?.status === 403;
  const noMetrics = metricsError !== null && !noPermissions;

  // Process the default charts through any registered processors. Memoized so
  // a re-render neither re-runs the processors nor recreates the chart list,
  // which would remount the charts and their subscriptions. Processors get
  // copies, so changes they make in place do not outlive this Overview.
  const charts = React.useMemo(
    () =>
      chartProcessors.reduce(
        (currentCharts, p) => p.processor(currentCharts),
        defaultOverviewCharts.map(chart => ({ ...chart }))
      ),
    [chartProcessors]
  );

  return (
    <PageGrid>
      <SectionBox title={t('translation|Overview')} py={2} mt={[4, 0, 0]}>
        {noPermissions ? (
          <ClusterGroupErrorMessage errors={[metricsError]} />
        ) : (
          <overviewChartDataContext.Provider
            value={{
              nodes,
              pods,
              podsLoaded: podsQuery.isSuccess,
              nodeMetrics,
              metricsError,
              noMetrics,
            }}
          >
            <Grid container justifyContent="flex-start" alignItems="stretch" spacing={4}>
              {charts.map(chart => (
                <Grid key={chart.id} item xs sx={{ maxWidth: '300px' }}>
                  <chart.component />
                </Grid>
              ))}
            </Grid>
          </overviewChartDataContext.Provider>
        )}
      </SectionBox>
      <EventsSection />
    </PageGrid>
  );
}

function EventsSection() {
  const EVENT_WARNING_SWITCH_FILTER_STORAGE_KEY = 'EVENT_WARNING_SWITCH_FILTER_STORAGE_KEY';
  const EVENT_WARNING_SWITCH_DEFAULT = true;
  const { t } = useTranslation(['translation', 'glossary']);
  const location = useLocation();
  const queryParams = new URLSearchParams(location.search);
  const eventsFilter = queryParams.get('eventsFilter');
  const filterFunc = useFilterFunc<Event>(['.jsonData.involvedObject.kind']);
  const [isWarningEventSwitchChecked, setIsWarningEventSwitchChecked] = React.useState(
    Boolean(
      JSON.parse(
        localStorage.getItem(EVENT_WARNING_SWITCH_FILTER_STORAGE_KEY) ||
          EVENT_WARNING_SWITCH_DEFAULT.toString()
      )
    )
  );
  const namespace = useNamespaces();
  const { items: events, errors: eventsErrors } = Event.useList({
    limit: Event.maxLimit,
    namespace,
    refetchInterval: OVERVIEW_REFETCH_INTERVAL_MS,
  });

  const warningActionFilterFunc = React.useCallback(
    (event: Event, search?: string) => {
      if (!filterFunc(event, search)) {
        return false;
      }

      if (isWarningEventSwitchChecked) {
        return event.jsonData.type === 'Warning';
      }

      // Return true because if we reach this point, it means we're only filtering by
      // the default filterFunc (and its result was 'true').
      return true;
    },
    [filterFunc, isWarningEventSwitchChecked]
  );

  const numWarnings = React.useMemo(
    () => events?.filter(e => e.type === 'Warning').length ?? '?',
    [events]
  );

  function makeStatusLabel(event: Event) {
    return (
      <StatusLabel
        status={event.type === 'Normal' ? '' : 'warning'}
        sx={(theme: Theme) => ({
          [theme.breakpoints.up('md')]: {
            display: 'unset',
          },
        })}
      >
        {event.reason}
      </StatusLabel>
    );
  }

  function makeObjectLink(event: Event) {
    const obj = event.involvedObjectInstance;
    if (!!obj) {
      return <Link kubeObject={obj} />;
    }

    return event.involvedObject.name;
  }

  return (
    <ResourceListView
      title={t('glossary|Events')}
      headerProps={{
        noNamespaceFilter: false,
        titleSideActions: [
          <EventsLifetimeInfo key="event-lifetime-info" />,
          <FormControlLabel
            checked={isWarningEventSwitchChecked}
            label={t('Only warnings ({{ numWarnings }})', { numWarnings })}
            control={<Switch color="primary" />}
            onChange={(event, checked) => {
              localStorage.setItem(EVENT_WARNING_SWITCH_FILTER_STORAGE_KEY, checked.toString());
              setIsWarningEventSwitchChecked(checked);
            }}
            key="warning-toggle"
          />,
        ],
      }}
      defaultGlobalFilter={eventsFilter ?? undefined}
      data={events}
      errors={eventsErrors}
      columns={[
        {
          id: 'type',
          label: t('Type'),
          gridTemplate: 'min-content',
          filterVariant: 'multi-select',
          getValue: event => event.involvedObject.kind,
        },
        {
          id: 'name',
          label: t('Name'),
          getValue: event => event.involvedObjectInstance?.getName() ?? event.involvedObject.name,
          render: event => makeObjectLink(event),
          gridTemplate: 'auto',
        },
        'namespace',
        'cluster',
        {
          id: 'node',
          label: t('glossary|Node'),
          gridTemplate: 'min-content',
          filterVariant: 'multi-select',
          getValue: event => event.source?.host ?? '',
        },
        {
          id: 'reason',
          label: t('Reason'),
          gridTemplate: 'min-content',
          filterVariant: 'multi-select',
          getValue: event => event.reason,
          render: event => (
            <LightTooltip title={event.reason} interactive>
              {makeStatusLabel(event)}
            </LightTooltip>
          ),
        },
        {
          id: 'message',
          label: t('Message'),
          getValue: event => event.message ?? '',
          render: event => (
            <ShowHideLabel labelId={event.metadata?.uid || ''}>{event.message || ''}</ShowHideLabel>
          ),
          gridTemplate: 'auto',
        },
        {
          id: 'count',
          label: t('Count'),
          gridTemplate: 'min-content',
          cellProps: { align: 'right' },
          getValue: event => event.count ?? null,
          render: event => event.count ?? '-',
        },
        {
          id: 'last-seen',
          label: t('Last Seen'),
          gridTemplate: 'min-content',
          cellProps: { align: 'right' },
          getValue: event => -new Date(event.lastOccurrence).getTime(),
          render: event => <DateLabel date={event.lastOccurrence} format="mini" />,
        },
      ]}
      filterFunction={warningActionFilterFunc}
      defaultSortingColumn={{ id: 'last-seen', desc: false }}
      id="headlamp-cluster.overview.events"
    />
  );
}
