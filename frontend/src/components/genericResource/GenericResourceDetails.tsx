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
import { useParams } from 'react-router';
import {
  apiResourceToParams,
  GENERIC_RESOURCE_LIST_ROUTE,
  getPollInterval,
} from '../../lib/k8s/genericResource';
import { createRouteURL } from '../../lib/router/createRouteURL';
import { EmptyContent, Loader } from '../common';
import { DetailsGrid } from '../common/Resource';
import { useApiResource, useResourceClass } from './useApiResources';

/** Shows, and allows editing of, a single object of any API resource. */
export function GenericResourceDetails() {
  const { t } = useTranslation(['translation']);
  const params = useParams<{
    group: string;
    version: string;
    resource: string;
    namespace?: string;
    name: string;
  }>();
  const { resource, isLoading } = useApiResource(params);
  const resourceClass = useResourceClass(resource);

  if (isLoading) {
    return <Loader title={t('translation|Loading API resources')} />;
  }

  if (!resource || !resourceClass) {
    return (
      <EmptyContent color="error">
        {t('translation|The API resource {{ name }} was not found in the selected clusters.', {
          name: params.resource,
        })}
      </EmptyContent>
    );
  }

  return (
    <DetailsGrid
      resourceType={resourceClass}
      name={params.name}
      namespace={params.namespace}
      withEvents
      // Resources without watch support, such as metrics, are polled instead.
      refetchInterval={getPollInterval(resource)}
      backLink={createRouteURL(GENERIC_RESOURCE_LIST_ROUTE, apiResourceToParams(resource))}
    />
  );
}
