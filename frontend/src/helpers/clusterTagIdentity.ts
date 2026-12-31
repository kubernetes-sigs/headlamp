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

import type { Cluster } from '../lib/k8s/cluster';

/** Identifies the source owning a tag draft, excluding refreshable tag metadata. */
export function getClusterTagIdentity(name: string, cluster?: Cluster | null): string {
  const clusterID = cluster?.meta_data?.clusterID;
  return JSON.stringify([
    name,
    clusterID || null,
    cluster?.meta_data?.source ?? null,
    cluster?.server ?? null,
    cluster?.auth_type ?? null,
  ]);
}

/** Captures ownership without invalidating snapshots for tag or token-choice refreshes. */
export function getClusterConfigIdentity(clusters: Record<string, Cluster> | null): string {
  return JSON.stringify(
    clusters === null
      ? null
      : Object.keys(clusters)
          .sort()
          .map(name => getClusterTagIdentity(name, clusters[name]))
  );
}
