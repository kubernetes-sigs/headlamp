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

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { useDispatch, useStore } from 'react-redux';
import { decodeBase64 } from '../helpers/base64';
import { getClusterConnectionSignal } from '../helpers/clusterAutoConnect';
import { ApiError } from '../lib/k8s/api/v2/ApiError';
import { clusterFetch } from '../lib/k8s/api/v2/fetch';
import {
  getClusterIdentityGeneration,
  IDENTITY_RESET_EVENT,
  registerIdentityQueryClient,
  registerIdentitySettingsStore,
} from '../lib/queryClient';
import { useTypedSelector } from '../redux/hooks';
import type { SettingsSource } from './adminSettingsSlice';
import { clearClusterSettings, setClusterSettings } from './adminSettingsSlice';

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
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }

    const srcVal = source[key];
    const tgtVal = target[key];

    if (
      typeof srcVal === 'object' &&
      srcVal !== null &&
      !Array.isArray(srcVal) &&
      typeof tgtVal === 'object' &&
      tgtVal !== null &&
      !Array.isArray(tgtVal)
    ) {
      target[key] = deepMerge(tgtVal, srcVal);
    } else {
      target[key] = srcVal;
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
  source: SettingsSource,
  signal?: AbortSignal
): Promise<SettingsFetchResult> {
  const ns = source.namespace ?? 'headlamp-tools';
  const isSecret = source.type?.toLowerCase() === 'secret';
  const resourceType = isSecret ? 'secrets' : 'configmaps';
  const url = `/api/v1/namespaces/${ns}/${resourceType}/${source.name}`;

  try {
    const response = await clusterFetch(url, { cluster: clusterName, method: 'GET', signal });
    const resource = await response.json();

    let raw: string | undefined;
    if (isSecret) {
      const encoded = resource?.data?.[SETTINGS_DATA_KEY];
      if (typeof encoded === 'string') {
        raw = decodeBase64(encoded);
      }
    } else {
      raw = resource?.data?.[SETTINGS_DATA_KEY];
    }

    if (typeof raw !== 'string') {
      return { data: null, failed: false };
    }

    return { data: JSON.parse(raw), failed: false };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { data: null, failed: false };
    }
    return { data: null, failed: true };
  }
}

export async function fetchSource(
  clusterName: string,
  source: SettingsSource,
  signal?: AbortSignal
): Promise<Record<string, any> | null> {
  return (await fetchSourceResult(clusterName, source, signal)).data;
}

/**
 * Fetches and merges settings from all sources for a single cluster.
 * Sources are merged in order: later sources override earlier ones.
 */
async function fetchClusterSources(
  clusterName: string,
  sources: SettingsSource[],
  signal?: AbortSignal
): Promise<SettingsFetchResult> {
  let merged: Record<string, any> | null = null;

  for (const source of sources) {
    const { data, failed } = await fetchSourceResult(clusterName, source, signal);
    if (failed) {
      return { data: null, failed: true };
    }
    if (data !== null) {
      merged = merged ? deepMerge(merged, data) : structuredClone(data);
    }
  }

  return { data: merged, failed: false };
}

/**
 * Resolves which clusters to fetch, expanding the "*" wildcard against known clusters.
 */
function resolveClusterNames(
  sources: Record<string, SettingsSource[]>,
  knownClusters: string[]
): { clusterName: string; clusterSources: SettingsSource[] }[] {
  const result: { clusterName: string; clusterSources: SettingsSource[] }[] = [];
  const wildcardSources = sources['*'];

  for (const cluster of knownClusters) {
    const specific = sources[cluster];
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
  knownClusters: string[],
  signal?: AbortSignal
): Promise<ClusterSettingsSnapshot> {
  const targets = resolveClusterNames(sources, knownClusters);
  if (targets.length === 0) {
    return { settings: {}, completeClusters: [] };
  }

  const entries = await Promise.all(
    targets.map(async ({ clusterName, clusterSources }) => {
      const identityGeneration = getClusterIdentityGeneration(clusterName);
      const requestSignal = signal
        ? AbortSignal.any([signal, getClusterConnectionSignal(clusterName)])
        : getClusterConnectionSignal(clusterName);
      const result = await fetchClusterSources(clusterName, clusterSources, requestSignal);
      return [clusterName, result, identityGeneration] as const;
    })
  );

  const result: Record<string, any> = {};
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
export function useClusterDefinedSettings(connectedClusters?: ReadonlySet<string>) {
  const dispatch = useDispatch();
  const queryClient = useQueryClient();
  const settingsStore = useStore();
  const sources = useTypedSelector(state => state.adminSettings.sources);
  const clusters = useTypedSelector(state => state.config.clusters);
  const currentClusterSettings = useTypedSelector(state => state.adminSettings.clusterSettings);

  const knownClusterNames = useMemo(() => (clusters ? Object.keys(clusters) : []), [clusters]);
  const fetchClusterNames = useMemo(
    () =>
      knownClusterNames.filter(
        clusterName => !connectedClusters || connectedClusters.has(clusterName)
      ),
    [connectedClusters, knownClusterNames]
  );

  const hasSources = Object.keys(sources).length > 0;
  useEffect(() => registerIdentityQueryClient(queryClient), [queryClient]);
  useEffect(() => registerIdentitySettingsStore(settingsStore), [settingsStore]);

  const { data: snapshot } = useQuery({
    queryKey: ['cluster-defined-settings', sources, fetchClusterNames],
    queryFn: ({ signal }) => fetchAllClusterSettings(sources, fetchClusterNames, signal),
    enabled: hasSources && fetchClusterNames.length > 0,
    refetchInterval: REFETCH_INTERVAL,
    structuralSharing: false,
  });
  const data = snapshot?.settings;

  useEffect(() => {
    const reset = (event: Event) => {
      const cluster = (event as CustomEvent<{ cluster?: string }>).detail?.cluster;
      dispatch(clearClusterSettings(cluster));
    };
    window.addEventListener(IDENTITY_RESET_EVENT, reset);
    return () => window.removeEventListener(IDENTITY_RESET_EVENT, reset);
  }, [dispatch]);

  useEffect(() => {
    const configuredClusters = new Set(
      resolveClusterNames(sources, knownClusterNames).map(target => target.clusterName)
    );
    if (!data) {
      const pruned = Object.fromEntries(
        Object.entries(currentClusterSettings).filter(([cluster]) =>
          configuredClusters.has(cluster)
        )
      );
      if (Object.keys(pruned).length !== Object.keys(currentClusterSettings).length) {
        dispatch(setClusterSettings(pruned));
      }
      return;
    }

    if (data) {
      const completeClusters = new Set(snapshot?.completeClusters ?? []);
      const nextSettings = { ...currentClusterSettings, ...data };
      for (const cluster of Object.keys(currentClusterSettings)) {
        if (
          !configuredClusters.has(cluster) ||
          (!(cluster in data) && completeClusters.has(cluster))
        ) {
          delete nextSettings[cluster];
        }
      }
      if (
        Object.entries(nextSettings).every(
          ([cluster, settings]) => currentClusterSettings[cluster] === settings
        ) &&
        Object.keys(nextSettings).length === Object.keys(currentClusterSettings).length
      ) {
        return;
      }
      dispatch(setClusterSettings(nextSettings));
    }
  }, [currentClusterSettings, data, dispatch, knownClusterNames, snapshot, sources]);
}
