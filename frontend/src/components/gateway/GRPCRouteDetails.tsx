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

import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import type { GatewayBackendReference } from '../../lib/k8s/gateway';
import GRPCRoute, { GRPCRouteMatch, GRPCRouteRule } from '../../lib/k8s/grpcRoute';
import EmptyContent from '../common/EmptyContent';
import InnerTable from '../common/InnerTable';
import LabelListItem from '../common/LabelListItem';
import NameValueTable from '../common/NameValueTable';
import { DetailsGrid } from '../common/Resource';
import SectionBox from '../common/SectionBox';
import {
  GatewayBackendRefTable,
  GatewayParentRefSection,
  ROUTE_FILTER_CONFIGURATION_WIDTH,
  ROUTE_FILTER_TYPE_WIDTH,
  type RouteFilter,
  RouteFilterConfiguration,
} from './utils';

function GRPCRouteRuleTable(props: { rule: GRPCRouteRule; namespace?: string; cluster?: string }) {
  const { rule, namespace, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  const mainRows = [
    {
      name: rule.name,
      withHighlightStyle: true,
      hide: rule.name === undefined,
    },
    {
      name: t('translation|Matches'),
      value: <GRPCRuleMatches matches={rule?.matches || []} />,
      valueFullRow: true,
      hide: (rule.matches?.length || 0) === 0,
    },
    {
      name: t('translation|BackendRefs'),
      value: (
        <GRPCRuleBackendRefs
          backendRefs={rule?.backendRefs || []}
          namespace={namespace}
          cluster={cluster}
        />
      ),
      valueFullRow: true,
      hide: (rule.backendRefs?.length || 0) === 0,
    },
    {
      name: t('translation|Filters'),
      value: <GRPCRuleFilters filters={rule?.filters || []} />,
      valueFullRow: true,
      hide: (rule.filters?.length || 0) === 0,
    },
  ];
  return <NameValueTable rows={mainRows} />;
}

export interface GRPCRuleMatchesProps {
  matches?: GRPCRouteMatch[];
}

export function GRPCRuleMatches(props: GRPCRuleMatchesProps) {
  const { matches } = props;
  const { t } = useTranslation();
  if (!matches) {
    return null;
  }

  return (
    <InnerTable
      columns={[
        {
          label: t('translation|Match Type'),
          getter: (data: GRPCRouteMatch) => data.method?.type,
        },
        {
          label: t('translation|Service'),
          getter: (data: GRPCRouteMatch) => data.method?.service,
        },
        {
          label: t('translation|Method'),
          getter: (data: GRPCRouteMatch) => data.method?.method,
        },
        {
          label: t('translation|Headers'),
          getter: (data: GRPCRouteMatch) => data.headers?.length,
        },
      ]}
      data={matches}
    />
  );
}

export interface GRPCRuleFiltersProps {
  filters?: RouteFilter[];
}

export function GRPCRuleFilters(props: GRPCRuleFiltersProps) {
  const { filters } = props;
  const { t } = useTranslation();
  if (!filters) {
    return null;
  }

  return (
    <InnerTable
      columns={[
        {
          label: t('translation|Filter Type'),
          getter: (data: RouteFilter) => data.type,
          gridTemplate: ROUTE_FILTER_TYPE_WIDTH,
        },
        {
          label: t('translation|Configuration'),
          getter: (data: RouteFilter) => <RouteFilterConfiguration filter={data} />,
          gridTemplate: ROUTE_FILTER_CONFIGURATION_WIDTH,
        },
      ]}
      data={filters}
    />
  );
}

export interface GRPCRuleBackendRefsProps {
  namespace?: string;
  /** Cluster of the route, so backend links open in that cluster. */
  cluster?: string;
  backendRefs?: GatewayBackendReference[];
}

export function GRPCRuleBackendRefs(props: GRPCRuleBackendRefsProps) {
  const { backendRefs, namespace, cluster } = props;
  if (!backendRefs) {
    return null;
  }

  return (
    <GatewayBackendRefTable backendRefs={backendRefs} namespace={namespace} cluster={cluster} />
  );
}

export default function GRPCRouteDetails(props: {
  name?: string;
  namespace?: string;
  cluster?: string;
}) {
  const params = useParams<{ namespace: string; name: string }>();
  const { name = params.name, namespace = params.namespace, cluster } = props;
  const { t } = useTranslation(['glossary', 'translation']);

  return (
    <DetailsGrid
      resourceType={GRPCRoute}
      name={name}
      namespace={namespace}
      cluster={cluster}
      extraInfo={grpcRoute =>
        grpcRoute && [
          {
            name: t('Hostnames'),
            value: <LabelListItem labels={grpcRoute.hostnames.map(hostname => `${hostname}`)} />,
            hide: grpcRoute.hostnames.length === 0,
          },
        ]
      }
      withEvents
      extraSections={(item: GRPCRoute) =>
        item && [
          {
            id: 'headlamp.grpcroute-rules',
            section: item && (
              <SectionBox title={t('Rules')}>
                {item.rules.length === 0 ? (
                  <EmptyContent>{t('No data')}</EmptyContent>
                ) : (
                  item.rules.map((rule: GRPCRouteRule, index: number) => (
                    <GRPCRouteRuleTable
                      rule={rule}
                      key={index}
                      namespace={namespace}
                      cluster={item.cluster ?? cluster}
                    />
                  ))
                )}
              </SectionBox>
            ),
          },
          {
            id: 'headlamp.grpcroute-parentrefs',
            section: (
              <GatewayParentRefSection
                parentRefs={item?.parentRefs || []}
                namespace={namespace}
                cluster={item.cluster ?? cluster}
              />
            ),
          },
        ]
      }
    />
  );
}
