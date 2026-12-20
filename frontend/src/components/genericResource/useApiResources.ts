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

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useSelectedClusters } from '../../lib/k8s';
import { apiDiscovery } from '../../lib/k8s/api/v2/apiDiscovery';
import type { ApiResource } from '../../lib/k8s/api/v2/ApiResource';
import {
  findApiResource,
  type GenericResourceParams,
  resolveResourceClass,
} from '../../lib/k8s/genericResource';
import type { KubeObjectClass } from '../../lib/k8s/KubeObject';

/**
 * Discovers the API resources served by the selected clusters. Shares its
 * query key with Advanced Search so both views reuse the same discovery data.
 */
export function useApiResources() {
  const selectedClusters = useSelectedClusters();
  return useQuery<ApiResource[]>({
    queryFn: () => apiDiscovery([...selectedClusters]),
    queryKey: ['api-discovery', ...selectedClusters],
  });
}

/**
 * Resolves the API resource identified by the route params of the generic
 * resource pages.
 */
export function useApiResource(params: Partial<GenericResourceParams>) {
  const { data, isLoading, error } = useApiResources();
  return { resource: findApiResource(data, params), isLoading, error };
}

/**
 * Picks the class used to list and show an API resource. A kind Headlamp
 * already has a dedicated class for keeps that class, so the generic pages
 * share its behaviour, actions and cache entries. Other kinds get a generic
 * class.
 */
export function useResourceClass(resource: ApiResource | undefined): KubeObjectClass | undefined {
  return useMemo(() => (resource ? resolveResourceClass(resource) : undefined), [resource]);
}
