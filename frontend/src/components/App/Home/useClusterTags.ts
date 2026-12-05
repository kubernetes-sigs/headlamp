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

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { loadRawClusterSettings, parseClusterSettings } from '../../../helpers/clusterSettings';
import {
  CLUSTER_TAGS_CHANGED_EVENT,
  ClusterTags,
  loadClusterTags,
} from '../../../helpers/clusterTags';
import type { Cluster } from '../../../lib/k8s/cluster';

/** Calls onChange when cluster tags change in this window or in another tab. */
function subscribeToClusterTags(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith('cluster_settings.')) {
      onChange();
    }
  };
  window.addEventListener(CLUSTER_TAGS_CHANGED_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CLUSTER_TAGS_CHANGED_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * Returns the local tags of the given clusters, reloading them when they are changed in
 * this window or in another tab.
 *
 * @param clusterNames - Names of the clusters to load tags for. Keep the array stable.
 * @returns Tags keyed by cluster name.
 */
export function useClusterTags(
  clusterNames: string[],
  clusters?: Cluster[] | null
): Record<string, ClusterTags> {
  // A string, so the snapshot only changes when the stored settings do.
  const getStoredSettings = useCallback(
    () => JSON.stringify(clusterNames.map(loadRawClusterSettings)),
    [clusterNames]
  );
  const storedSettings = useSyncExternalStore(subscribeToClusterTags, getStoredSettings);

  return useMemo(() => {
    const storedByCluster = JSON.parse(storedSettings) as Array<string | null>;
    return Object.fromEntries(
      clusterNames.map((name, index) => [
        name,
        loadClusterTags(
          name,
          clusters?.find(c => c.name === name),
          parseClusterSettings(name, storedByCluster[index])
        ),
      ])
    );
  }, [clusterNames, clusters, storedSettings]);
}
