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
import { type AuthRequestResourceAttrs, KubeObject, type KubeObjectClass } from './KubeObject';
import MutatingWebhookConfiguration from './mutatingWebhookConfiguration';
import { ResourceClasses } from './resourceClasses';
import ValidatingWebhookConfiguration from './validatingWebhookConfiguration';
import VPA from './vpa';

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

/** How often resources that cannot be watched are refetched. */
export const UNWATCHABLE_POLL_INTERVAL_MS = 10_000;

/**
 * Returns how often the objects of an API resource should be refetched, or
 * undefined if the resource can be watched. Resources without watch support,
 * such as metrics, are polled instead.
 */
export function getPollInterval(resource: ApiResource): number | undefined {
  return resource.verbs?.includes('watch') === false ? UNWATCHABLE_POLL_INTERVAL_MS : undefined;
}

/** Verbs that change objects, and so are only offered when the API supports them. */
const MUTATING_VERBS = ['create', 'update', 'patch', 'delete', 'deletecollection'];

/**
 * Kinds with a dedicated class that ResourceClasses does not list. They need
 * to be resolved to that class too, so that every view sharing a query cache
 * entry builds the same kind of object.
 */
const EXTRA_DEDICATED_CLASSES: Record<string, KubeObjectClass> = {
  MutatingWebhookConfiguration,
  ValidatingWebhookConfiguration,
  VerticalPodAutoscaler: VPA,
};

/**
 * Picks the class used to list and show an API resource. A kind Headlamp
 * already has a dedicated class for keeps that class, so every view shares its
 * behaviour, actions and cache entries. Other kinds get a generic class.
 */
export function resolveResourceClass(resource: ApiResource): KubeObjectClass {
  const classes: Record<string, KubeObjectClass | undefined> = {
    ...(ResourceClasses as Record<string, KubeObjectClass>),
    ...EXTRA_DEDICATED_CLASSES,
  };
  const registered = Object.prototype.hasOwnProperty.call(classes, resource.kind)
    ? classes[resource.kind]
    : undefined;
  if (
    registered &&
    registered.apiName === resource.pluralName &&
    [registered.apiVersion].flat().includes(resource.apiVersion)
  ) {
    return registered;
  }
  return makeGenericResourceClass(resource);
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
    resource.verbs?.join(','),
  ].join('|');
  const cached = classCache.get(cacheKey);
  if (cached) return cached;

  const params = apiResourceToParams(resource);
  const verbs = resource.verbs;

  const GenericResource = class extends KubeObject {
    static kind = resource.kind;
    static apiName = resource.pluralName;
    static apiVersion = resource.apiVersion;
    static isNamespaced = resource.isNamespaced;

    /**
     * Reports mutating verbs the API does not advertise as not allowed, so the
     * create, edit and delete actions are left out for them. RBAC alone cannot
     * tell, as a cluster admin may do everything the API would accept.
     */
    static async getAuthorization(
      verb: string,
      reqResourceAttrs?: AuthRequestResourceAttrs,
      cluster?: string
    ) {
      if (verbs && MUTATING_VERBS.includes(verb) && !verbs.includes(verb)) {
        return {
          status: { allowed: false, reason: `The API does not support the ${verb} verb` },
        };
      }
      return super.getAuthorization(verb, reqResourceAttrs, cluster);
    }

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
