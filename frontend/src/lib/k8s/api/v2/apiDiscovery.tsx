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

import { ApiError } from './ApiError';
import type { ApiResource } from './ApiResource';
import { clusterFetch } from './fetch';

/**
 * Maximum number of top-level keys retained when summarizing an aggregated
 * discovery payload that arrived in an unexpected shape. Exported so the
 * test suite can pin the contract without hard-coding the value in two
 * places.
 */
export const MAX_SUMMARY_KEYS = 10;
const MAX_STRING_PREVIEW = 200;

/**
 * Discriminated shape returned by `summarizeAggregatedPayload`. Documents the
 * contract for callers/tests so they can pattern-match instead of duck-typing.
 */
export type PayloadSummary =
  | { type: 'null' }
  | { type: 'array'; length: number }
  | { type: 'object'; keys: string[]; truncated: boolean }
  | { type: 'string'; length: number; preview: string }
  | { type: 'number' | 'boolean' | 'undefined' | 'bigint' | 'symbol' | 'function'; value: unknown };

/**
 * Produces a bounded representation of an aggregated-discovery payload for
 * fallback debug logs. A real discovery response can carry thousands of
 * entries; dumping it to the console slows devtools and buries the actual
 * "why was this unusable" signal. We log the value's type plus the first few
 * top-level keys, which is enough to tell a missing `items` array apart from
 * a wholly unexpected shape without flooding the log. `null` and arrays are
 * handled separately so the type tag matches what the body actually was
 * (`typeof null === 'object'` would otherwise mislead, and `Object.keys` on
 * an array returns its indices, which is not useful diagnostically).
 */
function summarizeAggregatedPayload(value: unknown): PayloadSummary {
  if (value === null) {
    return { type: 'null' };
  }
  if (Array.isArray(value)) {
    return { type: 'array', length: value.length };
  }
  if (typeof value === 'object') {
    // Iterate with `for...in` and break early rather than `Object.keys` or
    // `Object.getOwnPropertyNames`, both of which would materialize every
    // own key into an array first and undo the "bounded" promise on a
    // payload with thousands of entries. `truncated` signals to the reader
    // that more keys exist; we deliberately don't report a full keyCount
    // since computing it requires the same full enumeration we're avoiding.
    const keys: string[] = [];
    let truncated = false;
    for (const k in value) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      if (keys.length < MAX_SUMMARY_KEYS) {
        keys.push(k);
      } else {
        truncated = true;
        break;
      }
    }
    return { type: 'object', keys, truncated };
  }
  if (typeof value === 'string') {
    // A successful JSON parse of a non-object body (e.g. a stray HTML proxy
    // page surfacing through `res.json()`) can produce an arbitrarily long
    // string; bound it so the log stays readable.
    return { type: 'string', length: value.length, preview: value.slice(0, MAX_STRING_PREVIEW) };
  }
  return {
    type: typeof value as 'number' | 'boolean' | 'undefined' | 'bigint' | 'symbol' | 'function',
    value,
  };
}

/**
 * Logs that one side of the aggregated discovery (`/api` or `/apis`) was
 * unusable. Failed fetches arrive as rejected results; missing or malformed
 * payloads arrive as fulfilled results whose `value` lacks an `items` array.
 * Bundled so the message format and summary behavior stay aligned between
 * the two paths.
 */
function logAggregatedUnusable(
  path: '/api' | '/apis',
  cluster: string,
  result: PromiseSettledResult<unknown>
): void {
  // Error rejections are small and useful as-is (stack, message). Anything
  // else might be a wrapped payload that is itself huge, so route it through
  // the same bounded summarizer used for fulfilled-but-malformed bodies.
  const detail =
    result.status === 'rejected'
      ? result.reason instanceof Error
        ? result.reason
        : summarizeAggregatedPayload(result.reason)
      : summarizeAggregatedPayload(result.value);
  console.debug(
    `Aggregated ${path} discovery unusable for cluster ${cluster}; falling back to legacy:`,
    detail
  );
}

function toClusterError(err: unknown, cluster: string): Error {
  if (err instanceof ApiError) {
    err.cluster ??= cluster;
    return err;
  }
  if (err instanceof Error) {
    return new ApiError(err.message, { cluster });
  }
  return new ApiError(
    typeof err === 'string' ? err : `API discovery failed for cluster ${cluster}`,
    { cluster }
  );
}

/**
 * Fetches one side of legacy discovery and validates that the parsed JSON is an object.
 */
async function fetchLegacyJsonOrThrow(
  path: '/api' | '/apis',
  cluster: string
): Promise<Record<string, unknown>> {
  const res = await clusterFetch(path, { cluster });
  const parsed = await res.json();
  // `res.json()` can return any JSON value (object, array, string,
  // number, boolean, null). Legacy discovery callers only care about
  // the `versions`/`groups` properties on an object body.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid legacy ${path} discovery payload for cluster ${cluster}`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Fetches one side of legacy discovery and logs/swallows any failure.
 * `clusterFetch` is not bare `fetch`: it already throws an `ApiError` on any
 * non-ok response (see `fetch.ts`), so non-2xx HTTP responses surface as
 * rejected promises and reach this `.catch` the same way a network failure
 * does. A `res.json()` parse rejection lands here too, so the log says
 * "fetch or parse" rather than just "fetch".
 */
function fetchLegacyOrLogFailure(
  path: '/api' | '/apis',
  cluster: string
): Promise<Record<string, unknown> | null> {
  return fetchLegacyJsonOrThrow(path, cluster).catch(err => {
    console.debug(`Legacy ${path} discovery fetch or parse failed for cluster ${cluster}:`, err);
    return null;
  });
}

/**
 * Processes the items from an aggregated API discovery response.
 * @param items - The array of discovery items from the Kubernetes API discovery endpoint
 * @param resultMap - Map to store the processed ApiResource objects
 * @param includeAllVersions - When true, processes every served version instead of only the first
 */
function processAggregatedDiscoveryItems(
  items: any[],
  resultMap: Map<string, ApiResource>,
  includeAllVersions = false
): void {
  items.forEach(
    (item: {
      metadata?: { name?: string };
      versions?: { resources?: any[]; version: string }[];
    }) => {
      const groupName = item.metadata?.name;
      if (item.versions && item.versions.length > 0) {
        const versionsToProcess = includeAllVersions ? item.versions : [item.versions[0]];
        for (const versionEntry of versionsToProcess) {
          if (versionEntry && typeof versionEntry.version === 'string') {
            const version = versionEntry.version;
            (versionEntry.resources || []).forEach(
              (resource: {
                verbs?: string[];
                resource?: string;
                singularResource?: string;
                responseKind?: { kind?: string };
                scope?: string;
              }) => {
                if (
                  !resource.verbs ||
                  !resource.verbs.includes('list') ||
                  !resource.resource ||
                  !resource.responseKind?.kind
                ) {
                  return;
                }

                const pluralName = resource.resource;
                const singularName = resource.singularResource || '';
                const kind = resource.responseKind.kind;
                const isNamespaced = resource.scope === 'Namespaced';
                const apiVersion = groupName ? `${groupName}/${version}` : version;

                const resourceObj: ApiResource = {
                  apiVersion,
                  version,
                  groupName,
                  pluralName,
                  singularName,
                  kind,
                  isNamespaced,
                };
                resultMap.set(`${resourceObj.apiVersion}\0${resourceObj.pluralName}`, resourceObj);
              }
            );
          }
        }
      }
    }
  );
}

/**
 * Extracts legacy group versions to query: preferredVersion first, optionally
 * followed by every other served version in `group.versions`.
 */
function getLegacyGroupVersions(group: any, includeAllVersions: boolean): string[] {
  const preferred =
    typeof group?.preferredVersion?.version === 'string' &&
    group.preferredVersion.version.length > 0
      ? group.preferredVersion.version
      : undefined;

  if (!includeAllVersions) {
    if (preferred) {
      return [preferred];
    }
    const fallback = group?.versions?.[0]?.version;
    return typeof fallback === 'string' && fallback.length > 0 ? [fallback] : [];
  }

  const versions = new Set<string>();
  if (preferred) {
    versions.add(preferred);
  }
  if (Array.isArray(group?.versions)) {
    for (const v of group.versions) {
      if (typeof v?.version === 'string' && v.version.length > 0) {
        versions.add(v.version);
      }
    }
  }
  return Array.from(versions);
}

/**
 * Processes the items from a legacy (unaggregated) API discovery response.
 */
function processLegacyApiResourceList(
  resources: any[],
  groupName: string | undefined,
  version: string,
  resultMap: Map<string, ApiResource>
): void {
  resources.forEach(
    (resource: {
      name?: string;
      singularName?: string;
      namespaced?: boolean;
      kind?: string;
      verbs?: string[];
    }) => {
      if (!resource.verbs || !resource.verbs.includes('list') || !resource.name || !resource.kind) {
        return;
      }

      const pluralName = resource.name;
      const singularName = resource.singularName || '';
      const kind = resource.kind;
      const isNamespaced = !!resource.namespaced;
      const apiVersion = groupName ? `${groupName}/${version}` : version;

      const resourceObj: ApiResource = {
        apiVersion,
        version,
        groupName,
        pluralName,
        singularName,
        kind,
        isNamespaced,
      };
      resultMap.set(`${resourceObj.apiVersion}\0${resourceObj.pluralName}`, resourceObj);
    }
  );
}

async function discoverSingleCluster(
  cluster: string,
  resultMap: Map<string, ApiResource>,
  options: { includeAllVersions: boolean; throwOnError: boolean }
): Promise<void> {
  const { includeAllVersions, throwOnError } = options;
  let useFallback = false;
  let apiAggregatedOk = false;
  let apisAggregatedOk = false;

  try {
    const apiAggregatedPromise = clusterFetch('/api', {
      cluster,
      headers: { Accept: 'application/json;v=v2;g=apidiscovery.k8s.io;as=APIGroupDiscoveryList' },
    }).then(res => res.json());

    const apisAggregatedPromise = clusterFetch('/apis', {
      cluster,
      headers: { Accept: 'application/json;v=v2;g=apidiscovery.k8s.io;as=APIGroupDiscoveryList' },
    }).then(res => res.json());

    const [apiAggregatedResult, apisAggregatedResult] = await Promise.allSettled([
      apiAggregatedPromise,
      apisAggregatedPromise,
    ]);

    if (
      apiAggregatedResult.status === 'fulfilled' &&
      apiAggregatedResult.value &&
      Array.isArray(apiAggregatedResult.value.items)
    ) {
      processAggregatedDiscoveryItems(
        apiAggregatedResult.value.items,
        resultMap,
        includeAllVersions
      );
      apiAggregatedOk = true;
    }

    if (
      apisAggregatedResult.status === 'fulfilled' &&
      apisAggregatedResult.value &&
      Array.isArray(apisAggregatedResult.value.items)
    ) {
      processAggregatedDiscoveryItems(
        apisAggregatedResult.value.items,
        resultMap,
        includeAllVersions
      );
      apisAggregatedOk = true;
    }

    if (!apiAggregatedOk) {
      logAggregatedUnusable('/api', cluster, apiAggregatedResult);
    }
    if (!apisAggregatedOk) {
      logAggregatedUnusable('/apis', cluster, apisAggregatedResult);
    }
    if (!apiAggregatedOk || !apisAggregatedOk) {
      useFallback = true;
    }
  } catch (error) {
    console.debug(
      `Aggregated API discovery threw for cluster ${cluster}; falling back to legacy:`,
      error
    );
    useFallback = true;
  }

  if (!useFallback) {
    return;
  }

  /**
   * Fetches core legacy `/api/<version>` resource lists in parallel and merges them
   * into `resultMap` in the input version order.
   */
  async function fetchLegacyCoreResources(
    versions: unknown[],
    cluster: string,
    resultMap: Map<string, ApiResource>
  ): Promise<void> {
    const validVersions = versions.filter(
      (v): v is string => typeof v === 'string' && v.length > 0
    );
    if (validVersions.length === 0) {
      return;
    }

    const results = await Promise.all(
      validVersions.map(async v => {
        try {
          const coreResourcesResponse = await clusterFetch(`/api/${v}`, { cluster });
          const coreResources = await coreResourcesResponse.json();
          return Array.isArray(coreResources?.resources) ? coreResources.resources : null;
        } catch (e) {
          console.debug(
            `Failed to fetch core API resources for cluster ${cluster}:`,
            { version: v },
            e
          );
          return null;
        }
      })
    );

    validVersions.forEach((version, index) => {
      const resources = results[index];
      if (resources) {
        processLegacyApiResourceList(resources, undefined, version, resultMap);
      }
    });
  }

  /**
   * Fetches legacy `/apis/<group>/<version>` resource lists in parallel and merges
   * them into `resultMap` in `groupVersionPairs` order so preferred versions are
   * never overtaken by faster responses from non-preferred versions.
   */
  async function fetchLegacyGroupResources(
    groupVersionPairs: { groupName: string; version: string }[],
    cluster: string,
    resultMap: Map<string, ApiResource>,
    throwIfAllFail: boolean
  ): Promise<void> {
    if (groupVersionPairs.length === 0) {
      return;
    }

    let firstGroupError: unknown = null;
    const results = await Promise.all(
      groupVersionPairs.map(async ({ groupName, version }) => {
        try {
          const groupResourcesResponse = await clusterFetch(`/apis/${groupName}/${version}`, {
            cluster,
          });
          const groupResources = await groupResourcesResponse.json();
          if (!groupResources || !Array.isArray(groupResources.resources)) {
            if (throwIfAllFail) {
              throw new Error(
                `Invalid legacy /apis/${groupName}/${version} payload for cluster ${cluster}`
              );
            }
            return null;
          }
          return groupResources.resources;
        } catch (e) {
          firstGroupError ??= e;
          console.debug(
            `Failed to fetch group API resources for cluster ${cluster}:`,
            { group: groupName, version },
            e
          );
          return null;
        }
      })
    );

    let succeededGroupFetches = 0;
    groupVersionPairs.forEach(({ groupName, version }, index) => {
      const resources = results[index];
      if (resources) {
        processLegacyApiResourceList(resources, groupName, version, resultMap);
        succeededGroupFetches++;
      }
    });

    if (throwIfAllFail && succeededGroupFetches === 0 && firstGroupError) {
      throw toClusterError(firstGroupError, cluster);
    }
  }

  function collectLegacyGroupVersionPairs(
    groups: unknown[],
    includeAllVersions: boolean
  ): { groupName: string; version: string }[] {
    const pairs: { groupName: string; version: string }[] = [];
    for (const group of groups as any[]) {
      const groupName = group?.name;
      if (typeof groupName !== 'string' || groupName.length === 0) {
        continue;
      }
      for (const version of getLegacyGroupVersions(group, includeAllVersions)) {
        pairs.push({ groupName, version });
      }
    }
    return pairs;
  }

  if (!throwOnError) {
    try {
      const [coreApiVersionsData, apiGroupsData] = await Promise.all([
        apiAggregatedOk ? Promise.resolve(null) : fetchLegacyOrLogFailure('/api', cluster),
        apisAggregatedOk ? Promise.resolve(null) : fetchLegacyOrLogFailure('/apis', cluster),
      ]);

      if (coreApiVersionsData && Array.isArray(coreApiVersionsData.versions)) {
        await fetchLegacyCoreResources(coreApiVersionsData.versions, cluster, resultMap);
      }

      if (apiGroupsData && Array.isArray(apiGroupsData.groups)) {
        const pairs = collectLegacyGroupVersionPairs(apiGroupsData.groups, includeAllVersions);
        await fetchLegacyGroupResources(pairs, cluster, resultMap, false);
      }
    } catch (legacyError) {
      console.debug(`Failed to fetch legacy API resources for cluster ${cluster}:`, legacyError);
    }
    return;
  }

  const [coreLegacyResult, apisLegacyResult] = await Promise.allSettled([
    apiAggregatedOk ? Promise.resolve(null) : fetchLegacyJsonOrThrow('/api', cluster),
    apisAggregatedOk ? Promise.resolve(null) : fetchLegacyJsonOrThrow('/apis', cluster),
  ]);

  if (!apisAggregatedOk && apisLegacyResult.status === 'rejected') {
    throw toClusterError(apisLegacyResult.reason, cluster);
  }

  const coreApiVersionsData =
    !apiAggregatedOk && coreLegacyResult.status === 'fulfilled' ? coreLegacyResult.value : null;
  if (!apiAggregatedOk && coreLegacyResult.status === 'rejected') {
    console.debug(
      `Legacy /api discovery fetch or parse failed for cluster ${cluster}:`,
      coreLegacyResult.reason
    );
  }

  if (coreApiVersionsData && Array.isArray(coreApiVersionsData.versions)) {
    await fetchLegacyCoreResources(coreApiVersionsData.versions, cluster, resultMap);
  }

  if (!apisAggregatedOk && apisLegacyResult.status === 'fulfilled' && apisLegacyResult.value) {
    const apiGroupsData = apisLegacyResult.value;
    if (!Array.isArray(apiGroupsData.groups)) {
      throw new ApiError(`Invalid legacy /apis discovery groups for cluster ${cluster}`, {
        cluster,
      });
    }

    const groupVersionPairs = collectLegacyGroupVersionPairs(
      apiGroupsData.groups,
      includeAllVersions
    );
    await fetchLegacyGroupResources(groupVersionPairs, cluster, resultMap, true);
  }
}

/**
 * Discovers all served API resources for a single cluster, enumerating every
 * served group version and propagating terminal discovery failures.
 *
 * @param cluster - Cluster name to discover API resources from
 * @returns list of API resources served by the cluster
 */
export async function discoverClusterApiResources(cluster: string): Promise<ApiResource[]> {
  if (!cluster) {
    return [];
  }

  const resultMap = new Map<string, ApiResource>();
  await discoverSingleCluster(cluster, resultMap, {
    includeAllVersions: true,
    throwOnError: true,
  });
  return Array.from(resultMap.values());
}

/**
 * Discovers available API resources from Kubernetes clusters.
 * - Only resources that support the 'list' verb are included in the results
 *
 * @param clusters - An array of cluster names to discover API resources from
 * @returns list of API resources
 *
 */
export async function apiDiscovery(clusters: string[]): Promise<ApiResource[]> {
  const resultMap = new Map<string, ApiResource>();

  for (const cluster of clusters) {
    await discoverSingleCluster(cluster, resultMap, {
      includeAllVersions: false,
      throwOnError: false,
    });
  }

  return Array.from(resultMap.values());
}
