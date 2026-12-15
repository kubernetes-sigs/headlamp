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
import type { DeviceRequest } from '../../lib/k8s/resourceClaim';
import { getRequestedDeviceClasses } from '../../lib/k8s/resourceClaim';
import Link from '../common/Link';
import SimpleTable from '../common/SimpleTable';
import { NameValueLines } from './ResourceSliceDevices';

function capacityRequests(request: DeviceRequest) {
  return [
    request.exactly?.capacity?.requests,
    ...(request.firstAvailable?.map(alternative => alternative.capacity?.requests) ?? []),
  ].filter(
    (entries): entries is Record<string, string> => !!entries && Object.keys(entries).length > 0
  );
}

export interface DeviceRequestsTableProps {
  requests: DeviceRequest[];
  cluster?: string;
  emptyMessage: string;
}

export default function DeviceRequestsTable({
  requests,
  cluster,
  emptyMessage,
}: DeviceRequestsTableProps) {
  const { t } = useTranslation(['glossary', 'translation']);
  const hasCapacityRequests = requests.some(request => capacityRequests(request).length > 0);
  // Alternatives often share a device class, so their names are what tell them apart,
  // and they are what the allocated devices name as the chosen alternative.
  const hasAlternatives = requests.some(request => !!request.firstAvailable?.length);

  return (
    <SimpleTable
      columns={[
        {
          label: t('translation|Request'),
          getter: (request: DeviceRequest) => request.name,
        },
        ...(hasAlternatives
          ? [
              {
                label: t('translation|Alternatives'),
                getter: (request: DeviceRequest) =>
                  request.firstAvailable?.map(subrequest => (
                    <div key={subrequest.name}>{subrequest.name}</div>
                  )),
              },
            ]
          : []),
        {
          label: t('glossary|Device Classes'),
          getter: (request: DeviceRequest) =>
            getRequestedDeviceClasses(request).map((className, index) => (
              <div key={`${className}-${index}`}>
                <Link routeName="deviceClass" params={{ name: className }} activeCluster={cluster}>
                  {className}
                </Link>
              </div>
            )),
        },
        {
          label: t('translation|Count'),
          gridTemplate: 'min-content',
          getter: (request: DeviceRequest) =>
            request.exactly
              ? request.exactly.allocationMode === 'All'
                ? t('translation|All')
                : request.exactly.count ?? ''
              : request.firstAvailable?.map(subrequest => (
                  <div key={subrequest.name}>
                    {subrequest.allocationMode === 'All'
                      ? t('translation|All')
                      : subrequest.count ?? ''}
                  </div>
                )),
        },
        ...(hasCapacityRequests
          ? [
              {
                label: t('translation|Capacity Requests'),
                getter: (request: DeviceRequest) => {
                  if (request.exactly) {
                    return (
                      <NameValueLines
                        values={Object.entries(request.exactly.capacity?.requests ?? {})}
                      />
                    );
                  }

                  // One line per alternative, with its capacities sorted like NameValueLines.
                  return request.firstAvailable?.map(alternative => {
                    const capacities = Object.entries(alternative.capacity?.requests ?? {}).sort(
                      ([a], [b]) => a.localeCompare(b)
                    );
                    return (
                      <div key={alternative.name}>
                        {alternative.name}:{' '}
                        {capacities.length
                          ? capacities.map(([name, value]) => `${name}: ${value}`).join(', ')
                          : '—'}
                      </div>
                    );
                  });
                },
              },
            ]
          : []),
      ]}
      data={requests}
      emptyMessage={emptyMessage}
    />
  );
}
