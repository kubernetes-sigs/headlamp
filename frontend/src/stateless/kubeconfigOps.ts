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

import * as jsyaml from 'js-yaml';
import { decodeBase64, encodeBase64 } from '../helpers/base64';
import { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { visitKubeconfigRows } from './visitKubeconfigRows';

export type KubeconfigContextEntry = KubeconfigObject['contexts'][number];

export interface UpsertKubeconfigOptions {
  /** Cluster or custom name that must exist when `requireExisting` is true. */
  targetClusterName?: string;
  /** Abort without changes if `targetClusterName` is absent from stored rows. */
  requireExisting?: boolean;
}

/** Returns the custom Headlamp display name attached to a kubeconfig context, if set. */
export function getContextCustomName(context: KubeconfigContextEntry): string | undefined {
  const customName = context.context?.extensions?.find(
    extension => extension.name === 'headlamp_info'
  )?.extension?.customName;
  return typeof customName === 'string' && customName.length > 0 ? customName : undefined;
}

/**
 * Matches stored contexts matching a cluster name, custom name, or static clusterID.
 */
export function findMatchingContexts(
  clusterName: string,
  parsedKubeconfig: KubeconfigObject,
  clusterID?: string
) {
  let matchingContext;
  let matchingKubeconfig;

  // Note: currently clusterID is being used for non dynamic clusters only
  if (clusterID) {
    // Find source for the kubeconfig
    const source = parsedKubeconfig.contexts.find(
      context => context.context?.clusterID === clusterID
    )?.context?.source;

    // Find the context with the matching clusterID
    if (source === 'kubeconfig') {
      matchingKubeconfig = parsedKubeconfig.contexts.find(
        context => context.context?.clusterID === clusterID
      );
    }
  } else {
    // Find the context with the matching cluster name or custom name in headlamp_info
    matchingContext = parsedKubeconfig.contexts.find(
      context => context?.name === clusterName || getContextCustomName(context) === clusterName
    );

    matchingKubeconfig = parsedKubeconfig.contexts.find(context => context?.name === clusterName);
  }

  return { matchingKubeconfig, matchingContext };
}

/** Parses base64-encoded kubeconfig YAML, returning null if invalid or missing contexts. */
export function parseKubeconfigSafe(kubeconfig: string): KubeconfigObject | null {
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as KubeconfigObject).contexts)
    ) {
      return null;
    }
    return parsed as KubeconfigObject;
  } catch {
    return null;
  }
}

/** Collects context names and Headlamp custom names declared in a parsed kubeconfig. */
export function getKubeconfigContextNames(parsed: KubeconfigObject): Set<string> {
  const names = new Set<string>();
  parsed.contexts.forEach(entry => {
    if (entry?.name) {
      names.add(entry.name);
    }
    const customName = entry ? getContextCustomName(entry) : undefined;
    if (customName) {
      names.add(customName);
    }
  });
  return names;
}

/**
 * Strips matching contexts from a parsed kubeconfig and prunes orphaned clusters and users
 * separately so identically named cluster and user entries do not cross-retain each other.
 */
export function removeContextsFromKubeconfig(
  parsed: KubeconfigObject,
  shouldRemove: (context: KubeconfigContextEntry) => boolean
): { kubeconfig: KubeconfigObject; removed: boolean } {
  const originalContexts = Array.isArray(parsed.contexts) ? parsed.contexts : [];
  const removedNames = new Set<string>();
  const remainingContexts = originalContexts.filter(context => {
    if (shouldRemove(context)) {
      if (context?.name) {
        removedNames.add(context.name);
      }
      return false;
    }
    return true;
  });

  if (remainingContexts.length === originalContexts.length) {
    return { kubeconfig: parsed, removed: false };
  }

  const updated: KubeconfigObject = {
    ...parsed,
    contexts: remainingContexts,
  };

  const currentContext = updated['current-context'];
  if (currentContext && removedNames.has(currentContext)) {
    const nextContext = remainingContexts[0]?.name;
    if (nextContext) {
      updated['current-context'] = nextContext;
    } else {
      Reflect.deleteProperty(updated, 'current-context');
    }
  }

  const remainingClusters = new Set<string>();
  const remainingUsers = new Set<string>();
  remainingContexts.forEach(entry => {
    if (entry.context?.cluster) {
      remainingClusters.add(entry.context.cluster);
    }
    if (entry.context?.user) {
      remainingUsers.add(entry.context.user);
    }
  });

  if (Array.isArray(updated.clusters)) {
    updated.clusters = updated.clusters.filter(cluster => remainingClusters.has(cluster.name));
  }
  if (Array.isArray(updated.users)) {
    updated.users = updated.users.filter(user => remainingUsers.has(user.name));
  }

  return { kubeconfig: updated, removed: true };
}

function matchesTargetNames(context: KubeconfigContextEntry, targetNames: Set<string>): boolean {
  if (context?.name && targetNames.has(context.name)) {
    return true;
  }
  const customName = context ? getContextCustomName(context) : undefined;
  return customName !== undefined && targetNames.has(customName);
}

/**
 * Atomically stores a stateless kubeconfig in IndexedDB after stripping any older
 * copies of matching context or custom names across existing rows.
 */
export function upsertStatelessClusterKubeconfig(
  kubeconfig: string,
  options?: UpsertKubeconfigOptions
): Promise<void> {
  const incoming = parseKubeconfigSafe(kubeconfig);
  const targetNames = incoming ? getKubeconfigContextNames(incoming) : new Set<string>();
  const targetClusterName = options?.targetClusterName;
  const requireExisting = Boolean(options?.requireExisting);

  if (targetClusterName) {
    targetNames.add(targetClusterName);
  }

  if (!requireExisting && targetNames.size === 0) {
    return visitKubeconfigRows<void>('readwrite', (_cursor, store) => {
      store.add({ kubeconfig });
      return { value: undefined };
    });
  }

  let replacedInPlace = false;
  let foundTargetCluster = !requireExisting;

  return visitKubeconfigRows<void>('readwrite', (cursor, store) => {
    if (!cursor) {
      if (!foundTargetCluster) {
        throw new Error(
          `No existing kubeconfig found for cluster ${targetClusterName} and create is false`
        );
      }
      if (!replacedInPlace) {
        store.add({ kubeconfig });
      }
      return { value: undefined };
    }

    const row = cursor.value;
    const parsed = parseKubeconfigSafe(row.kubeconfig);
    let pruned: { kubeconfig: KubeconfigObject; removed: boolean } | null = null;
    if (parsed) {
      if (targetClusterName && !foundTargetCluster) {
        const { matchingKubeconfig, matchingContext } = findMatchingContexts(
          targetClusterName,
          parsed
        );
        if (matchingKubeconfig || matchingContext) {
          foundTargetCluster = true;
        }
      }

      pruned = removeContextsFromKubeconfig(parsed, context =>
        matchesTargetNames(context, targetNames)
      );
    }

    if (pruned?.removed) {
      if (pruned.kubeconfig.contexts.length === 0) {
        if (!replacedInPlace) {
          cursor.update({ ...row, kubeconfig });
          replacedInPlace = true;
        } else {
          cursor.delete();
        }
      } else {
        cursor.update({ ...row, kubeconfig: encodeBase64(jsyaml.dump(pruned.kubeconfig)) });
      }
    }

    return undefined;
  });
}
