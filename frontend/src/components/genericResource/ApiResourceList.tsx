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
import type { ApiResource } from '../../lib/k8s/api/v2/ApiResource';
import { apiResourceToParams, GENERIC_RESOURCE_LIST_ROUTE } from '../../lib/k8s/genericResource';
import { Link, Loader, SectionBox } from '../common';
import Table from '../common/Table';
import { useApiResources } from './useApiResources';

/**
 * Lists every API resource that the selected clusters serve, including kinds
 * Headlamp has no dedicated pages for, and links each one to its generic list.
 */
export function ApiResourceList() {
  const { t } = useTranslation(['translation']);
  const { data: resources, isLoading, error } = useApiResources();

  if (isLoading) {
    return <Loader title={t('translation|Loading API resources')} />;
  }

  return (
    <SectionBox title={t('translation|API Resources')}>
      <Table<ApiResource>
        data={resources ?? []}
        loading={isLoading}
        errorMessage={error ? String(error) : null}
        columns={[
          {
            id: 'kind',
            header: t('translation|Kind'),
            accessorFn: resource => resource.kind,
            Cell: ({ row: { original: resource } }) => (
              <Link routeName={GENERIC_RESOURCE_LIST_ROUTE} params={apiResourceToParams(resource)}>
                {resource.kind}
              </Link>
            ),
          },
          {
            id: 'name',
            header: t('translation|Resource'),
            accessorFn: resource => resource.pluralName,
          },
          {
            id: 'group',
            header: t('translation|API Group'),
            accessorFn: resource => resource.groupName ?? '',
          },
          {
            id: 'version',
            header: t('translation|Version'),
            accessorFn: resource => resource.version,
          },
          {
            id: 'scope',
            header: t('translation|Scope'),
            accessorFn: resource =>
              resource.isNamespaced ? t('translation|Namespaced') : t('translation|Cluster'),
          },
        ]}
        initialState={{ sorting: [{ id: 'kind', desc: false }] }}
      />
    </SectionBox>
  );
}
