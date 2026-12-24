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

/**
 * In-memory cache used by repeatStreamFunc to remember, per cluster and
 * resource, which API endpoints answered 404 and which one worked last.
 * This avoids probing the same missing endpoints on every mount or refresh.
 */

interface EndpointCacheEntry {
  /** Index of the endpoint that last streamed successfully. */
  preferred?: number;
  /** Indices of the endpoints that returned "endpoint not found". */
  notFound: Set<number>;
}

const CRD_RESOURCE = 'customresourcedefinitions';

// Keyed by cluster, then by resource key, so a cluster can be cleared at once.
const cache = new Map<string, Map<string, EndpointCacheEntry>>();

/** Builds the cache key for a list of endpoints from their group/version/resource. */
export function endpointCacheKey(
  apiInfo: { group: string; version: string; resource: string }[]
): string {
  return apiInfo.map(i => `${i.group}/${i.version}/${i.resource}`).join('|');
}

function getEntry(cluster: string, key: string, create: boolean) {
  let byResource = cache.get(cluster);
  if (!byResource) {
    if (!create) return undefined;
    byResource = new Map();
    cache.set(cluster, byResource);
  }
  let entry = byResource.get(key);
  if (!entry && create) {
    entry = { notFound: new Set() };
    byResource.set(key, entry);
  }
  return entry;
}

/**
 * Returns the order in which endpoint indices should be tried: the last
 * successful one first, then the rest, skipping endpoints known to be missing.
 * If every endpoint is known to be missing, the cache entry is dropped and all
 * endpoints are returned in their original order.
 */
export function getEndpointOrder(cluster: string, key: string, count: number): number[] {
  const all = Array.from({ length: count }, (_, i) => i);
  const entry = getEntry(cluster, key, false);
  if (!entry) return all;

  const candidates = all.filter(i => !entry.notFound.has(i));
  if (candidates.length === 0) {
    clearEndpointCache(cluster, key);
    return all;
  }

  const { preferred } = entry;
  if (preferred !== undefined && candidates.includes(preferred)) {
    return [preferred, ...candidates.filter(i => i !== preferred)];
  }
  return candidates;
}

/** Returns the index of the endpoint that last streamed successfully, if known. */
export function getPreferredEndpoint(cluster: string, key: string): number | undefined {
  return getEntry(cluster, key, false)?.preferred;
}

/** Records that the endpoint at the given index streamed successfully. */
export function recordEndpointSuccess(cluster: string, key: string, index: number) {
  const entry = getEntry(cluster, key, true)!;
  entry.preferred = index;
  entry.notFound.delete(index);
}

/** Records that the endpoint at the given index does not exist on the cluster. */
export function recordEndpointNotFound(cluster: string, key: string, index: number) {
  const entry = getEntry(cluster, key, true)!;
  entry.notFound.add(index);
  if (entry.preferred === index) {
    entry.preferred = undefined;
  }
}

/**
 * Clears cached endpoint information.
 *
 * @param cluster - Clear only this cluster. If omitted, everything is cleared.
 * @param key - Clear only this resource key within the cluster.
 */
export function clearEndpointCache(cluster?: string, key?: string) {
  if (cluster === undefined) {
    cache.clear();
    return;
  }
  if (key === undefined) {
    cache.delete(cluster);
    return;
  }
  cache.get(cluster)?.delete(key);
}

/** Whether the resource is the CustomResourceDefinition resource. */
export function isCrdResource(resource: string): boolean {
  return resource === CRD_RESOURCE;
}

/** Whether a URL points at the CustomResourceDefinition collection or one of its items. */
export function isCrdUrl(url: string): boolean {
  return new RegExp(`/${CRD_RESOURCE}(/|\\?|$)`).test(url);
}
