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

import { formatClusterPathParam, getSelectedClusters } from '../cluster';
import { createRouteURL } from '../router/createRouteURL';
import type { ApiResource } from './api/v2/ApiResource';
import { KubeObject, type KubeObjectClass } from './KubeObject';

/**
 * Path segment standing in for the core API group, whose name is the empty
 * string. A real API group is a DNS subdomain, so it can never be `-`.
 */
export const CORE_GROUP_PATH_SEGMENT = '-';

/** Route params that identify an API resource (a kind served by the cluster). */
export interface GenericResourceParams {
  group: string;
  version: string;
  resource: string;
}

/** Route name of the page listing every API resource a cluster serves. */
export const API_RESOURCES_ROUTE = 'apiResources';
/** Route name of the list page for a single API resource. */
export const GENERIC_RESOURCE_LIST_ROUTE = 'genericResourceList';
/** Route name of the details page for a namespaced object of an API resource. */
export const GENERIC_RESOURCE_DETAILS_ROUTE = 'genericResource';
/** Route name of the details page for a cluster scoped object of an API resource. */
export const GENERIC_CLUSTER_RESOURCE_DETAILS_ROUTE = 'genericClusterResource';

/** Converts an API resource to the route params that identify it. */
export function apiResourceToParams(resource: ApiResource): GenericResourceParams {
  return {
    group: resource.groupName || CORE_GROUP_PATH_SEGMENT,
    version: resource.version,
    resource: resource.pluralName,
  };
}

/** Finds the discovered API resource that the given route params identify. */
export function findApiResource(
  resources: ApiResource[] | undefined,
  params: Partial<GenericResourceParams>
): ApiResource | undefined {
  const group = params.group === CORE_GROUP_PATH_SEGMENT ? '' : params.group;
  return resources?.find(
    resource =>
      (resource.groupName ?? '') === group &&
      resource.version === params.version &&
      resource.pluralName === params.resource
  );
}

const classCache = new Map<string, KubeObjectClass>();

/**
 * Builds a {@link KubeObject} class for an API resource that Headlamp has no
 * dedicated class for, such as a built-in kind without its own pages or a kind
 * served by an aggregated API. Its details links point at the generic resource
 * pages.
 *
 * The same class is returned for the same resource, so it can safely be used
 * as a React dependency and as a query cache key.
 */
export function makeGenericResourceClass(resource: ApiResource): KubeObjectClass {
  const cacheKey = [
    resource.apiVersion,
    resource.pluralName,
    resource.kind,
    resource.isNamespaced,
  ].join('|');
  const cached = classCache.get(cacheKey);
  if (cached) return cached;

  const params = apiResourceToParams(resource);

  const GenericResource = class extends KubeObject {
    static kind = resource.kind;
    static apiName = resource.pluralName;
    static apiVersion = resource.apiVersion;
    static isNamespaced = resource.isNamespaced;
    static get detailsRoute() {
      return resource.isNamespaced
        ? GENERIC_RESOURCE_DETAILS_ROUTE
        : GENERIC_CLUSTER_RESOURCE_DETAILS_ROUTE;
    }

    static get listRoute() {
      return GENERIC_RESOURCE_LIST_ROUTE;
    }

    getDetailsLink() {
      return createRouteURL(this.detailsRoute, {
        ...params,
        namespace: this.getNamespace(),
        name: this.getName(),
        clusterPathParam: formatClusterPathParam(getSelectedClusters(), this.cluster),
      });
    }

    getListLink() {
      return createRouteURL(this.listRoute, params);
    }
  };

  classCache.set(cacheKey, GenericResource);
  return GenericResource;
}
