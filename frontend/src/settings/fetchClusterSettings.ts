/*
 * Copyright 2026 The Kubernetes Authors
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

import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { useDispatch, useStore } from 'react-redux';
import { useClustersConf } from '../lib/k8s';
import { ApiError } from '../lib/k8s/api/v2/ApiError';
import { clusterFetch } from '../lib/k8s/api/v2/fetch';
import {
  getClusterIdentityGeneration,
  registerIdentityQueryClient,
  registerIdentitySettingsStore,
} from '../lib/queryClient';
import { useTypedSelector } from '../redux/hooks';
import type { SettingsSource } from './adminSettingsSlice';
import {
  clearClusterSettings,
  markClusterSettingsReady,
  setClusterSettings,
} from './adminSettingsSlice';

const SETTINGS_DATA_KEY = 'settings.json';
const REFETCH_INTERVAL = 60_000; // 1 minute
type SettingsFetchResult = { data: Record<string, any> | null; failed: boolean };
export type ClusterSettingsSnapshot = {
  settings: Record<string, any>;
  completeClusters: string[];
};

/**
 * Deep merges source into target. Arrays and non-plain-objects are overwritten,
 * plain objects are merged recursively. Returns the mutated target.
 */
function deepMerge(target: Record<string, any>, source: Record<string, any>): Record<string, any> {
  for (const key of Object.keys(source)) {
    const srcVal = source[key];
    const tgtVal = Object.hasOwn(target, key) ? target[key] : undefined;

    if (
      typeof srcVal === 'object' &&
      srcVal !== null &&
      !Array.isArray(srcVal) &&
      typeof tgtVal === 'object' &&
      tgtVal !== null &&
      !Array.isArray(tgtVal)
    ) {
      Object.defineProperty(target, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: deepMerge(tgtVal, srcVal),
      });
    } else {
      Object.defineProperty(target, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: srcVal,
      });
    }
  }
  return target;
}

/**
 * Fetches a single source (ConfigMap or Secret) from a cluster.
 * Returns the parsed settings.json data, or null on failure.
 *
 * Fetches use the user's own credentials via `clusterFetch`, so Kubernetes RBAC
 * gates access: a user only receives source contents (including Secret data)
 * they could already read with `kubectl get`. Marking a setting as `hidden` or
 * `disabled` is a UI affordance, not a confidentiality boundary — anything
 * sensitive must be protected via RBAC on the underlying ConfigMap/Secret.
 */
async function fetchSourceResult(
  clusterName: string,
  source: SettingsSource
): Promise<SettingsFetchResult> {
  const ns = source.namespace ?? 'headlamp-tools';
  const isSecret = source.type?.toLowerCase() === 'secret';
  const resourceType = isSecret ? 'secrets' : 'configmaps';
  const url = `/api/v1/namespaces/${ns}/${resourceType}/${source.name}`;

  try {
    const response = await clusterFetch(url, { cluster: clusterName, method: 'GET' });
    const resource = await response.json();

    let raw: string | undefined;
    if (isSecret) {
      const encoded = resource?.data?.[SETTINGS_DATA_KEY];
      if (typeof encoded === 'string') {
        raw = new TextDecoder('utf-8', { fatal: true }).decode(
          Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
        );
      }
    } else {
      raw = resource?.data?.[SETTINGS_DATA_KEY];
    }

    if (typeof raw !== 'string') {
      return { data: null, failed: false };
    }

    const data: unknown = JSON.parse(raw);
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { data: null, failed: true };
    }
    return {
      data,
      failed: false,
    };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { data: null, failed: false };
    }
    return { data: null, failed: true };
  }
}

export async function fetchSource(
  clusterName: string,
  source: SettingsSource
): Promise<Record<string, any> | null> {
  return (await fetchSourceResult(clusterName, source)).data;
}

/**
 * Fetches and merges settings from all sources for a single cluster.
 * Sources are merged in order: later sources override earlier ones.
 */
async function fetchClusterSources(
  clusterName: string,
  sources: SettingsSource[]
): Promise<SettingsFetchResult> {
  let merged: Record<string, any> | null = null;

  for (const source of sources) {
    const { data, failed } = await fetchSourceResult(clusterName, source);
    if (failed) {
      return { data: null, failed: true };
    }
    if (data !== null) {
      merged = merged ? deepMerge(merged, data) : structuredClone(data);
    }
  }

  return { data: merged, failed: false };
}

export function hasConfiguredClusterSettingsSources(
  sources: Record<string, SettingsSource[]>,
  clusterName: string
): boolean {
  const wildcardSources = Object.hasOwn(sources, '*') ? sources['*'] : undefined;
  const clusterSources = Object.hasOwn(sources, clusterName) ? sources[clusterName] : undefined;
  return (wildcardSources?.length ?? 0) + (clusterSources?.length ?? 0) > 0;
}

/**
 * Resolves which clusters to fetch, expanding the "*" wildcard against known clusters.
 */
function resolveClusterNames(
  sources: Record<string, SettingsSource[]>,
  knownClusters: string[]
): { clusterName: string; clusterSources: SettingsSource[] }[] {
  const result: { clusterName: string; clusterSources: SettingsSource[] }[] = [];
  const wildcardSources = Object.hasOwn(sources, '*') ? sources['*'] : undefined;

  for (const cluster of knownClusters) {
    const specific = Object.hasOwn(sources, cluster) ? sources[cluster] : undefined;
    if (!specific && !wildcardSources) {
      continue;
    }

    const merged = [...(wildcardSources ?? []), ...(specific ?? [])];
    if (merged.length > 0) {
      result.push({ clusterName: cluster, clusterSources: merged });
    }
  }

  return result;
}

/**
 * Fetches cluster-defined settings for all allowed clusters.
 * Returns a map of cluster name to settings object.
 */
export async function fetchAllClusterSettings(
  sources: Record<string, SettingsSource[]>,
  knownClusters: string[]
): Promise<ClusterSettingsSnapshot> {
  const targets = resolveClusterNames(sources, knownClusters);
  if (targets.length === 0) {
    return { settings: {}, completeClusters: [] };
  }

  const entries = await Promise.all(
    targets.map(async ({ clusterName, clusterSources }) => {
      const identityGeneration = getClusterIdentityGeneration(clusterName);
      const result = await fetchClusterSources(clusterName, clusterSources);
      return [clusterName, result, identityGeneration] as const;
    })
  );

  const result: Record<string, any> = Object.create(null);
  const completeClusters = new Set<string>();
  for (const [clusterName, outcome, identityGeneration] of entries) {
    if (getClusterIdentityGeneration(clusterName) === identityGeneration && !outcome.failed) {
      completeClusters.add(clusterName);
      if (outcome.data !== null) {
        result[clusterName] = outcome.data;
      }
    }
  }
  return { settings: result, completeClusters: [...completeClusters] };
}

/**
 * Hook that fetches cluster-defined settings and dispatches them to Redux.
 * Only active when admin settings include sources.
 */
export function useClusterDefinedSettings() {
  const dispatch = useDispatch();
  const queryClient = useQueryClient();
  const settingsStore = useStore();
  const sources = useTypedSelector(state => state.adminSettings.sources);
  const clusters = useClustersConf();
  const currentClusterSettings = useTypedSelector(state => state.adminSettings.clusterSettings);
  const currentClusterSettingsReady = useTypedSelector(
    state => state.adminSettings.clusterSettingsReady
  );
  const clusterSettingsRevision = useTypedSelector(
    state => state.adminSettings.clusterSettingsRevision
  );

  const knownClusterNames = useMemo(() => (clusters ? Object.keys(clusters) : []), [clusters]);

  const hasSources = Object.keys(sources).length > 0;
  useEffect(() => registerIdentityQueryClient(queryClient), [queryClient]);
  useEffect(() => registerIdentitySettingsStore(settingsStore), [settingsStore]);

  const targets = useMemo(
    () => resolveClusterNames(sources, knownClusterNames),
    [knownClusterNames, sources]
  );
  const clusterQueries = useQueries({
    queries: targets.map(({ clusterName, clusterSources }) => ({
      queryKey: ['cluster-defined-settings', clusterName, clusterSources, clusterSettingsRevision],
      queryFn: async () => {
        const identityGeneration = getClusterIdentityGeneration(clusterName);
        const outcome = await fetchClusterSources(clusterName, clusterSources);
        return {
          clusterName,
          ...outcome,
          identityCurrent: getClusterIdentityGeneration(clusterName) === identityGeneration,
        };
      },
      enabled: hasSources && knownClusterNames.length > 0,
      refetchInterval: REFETCH_INTERVAL,
      structuralSharing: false,
    })),
  });

  useEffect(() => {
    const configuredClusters = new Set(targets.map(target => target.clusterName));
    const nextSettings = { ...currentClusterSettings };
    const newlyReadyClusters: string[] = [];
    for (const result of clusterQueries) {
      const snapshot = result.data;
      if (!snapshot || snapshot.failed || !snapshot.identityCurrent) {
        continue;
      }
      if (snapshot.data === null) {
        delete nextSettings[snapshot.clusterName];
      } else {
        Object.defineProperty(nextSettings, snapshot.clusterName, {
          configurable: true,
          enumerable: true,
          writable: true,
          value: snapshot.data,
        });
      }
      if (currentClusterSettingsReady[snapshot.clusterName] !== true) {
        newlyReadyClusters.push(snapshot.clusterName);
      }
    }
    const removedClusters = [
      ...new Set([
        ...Object.keys(currentClusterSettings),
        ...Object.keys(currentClusterSettingsReady),
      ]),
    ].filter(cluster => !configuredClusters.has(cluster));
    removedClusters.forEach(cluster => {
      delete nextSettings[cluster];
    });
    if (
      !(
        Object.entries(nextSettings).every(
          ([cluster, settings]) => currentClusterSettings[cluster] === settings
        ) && Object.keys(nextSettings).length === Object.keys(currentClusterSettings).length
      )
    ) {
      dispatch(setClusterSettings(nextSettings));
    }
    removedClusters.forEach(cluster => dispatch(clearClusterSettings(cluster)));
    if (newlyReadyClusters.length > 0) {
      dispatch(markClusterSettingsReady(newlyReadyClusters));
    }
  }, [clusterQueries, currentClusterSettings, currentClusterSettingsReady, dispatch, targets]);
}
