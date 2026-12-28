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

import {
  findMatchingContexts,
  kubeconfigContextNames,
  parseStoredKubeconfig,
} from './findMatchingContexts';
import { visitKubeconfigRows } from './visitKubeconfigRows';

/**
 * Finds a kubeconfig by cluster name.
 * @param clusterName The name of the cluster to find.
 * @param clusterID The ID for a cluster, composed of the kubeconfig path and cluster name
 * @returns A promise that resolves with the kubeconfig, or null if not found.
 * @throws Error if IndexedDB is not supported.
 * @throws Error if the kubeconfig is invalid.
 */

export function findKubeconfigByClusterName(
  /** The name of the cluster to find */
  clusterName: string,
  /** The ID for a cluster, composed of the kubeconfig path and cluster name */
  clusterID?: string,
  /** Whether raw kubeconfig context names may be used for mutation-only refreshes. */
  includeRawAliases = false
): Promise<string | null> {
  return visitKubeconfigRows<string | null>(
    'readonly',
    cursor => {
      if (!cursor) {
        return { value: null };
      }
      const kubeconfig = cursor.value.kubeconfig;
      const parsed = parseStoredKubeconfig(kubeconfig);
      if (!parsed) return;
      const { matchingKubeconfig, matchingContext } = findMatchingContexts(
        clusterName,
        parsed,
        clusterID,
        includeRawAliases
      );
      if (matchingKubeconfig || matchingContext) {
        return { value: kubeconfig };
      }
    },
    'prev'
  );
}

/** Finds a stored identity for an incoming raw/effective pair without mistaking a display alias. */
export function findKubeconfigByContextIdentity(clusterName: string, kubeconfig: string) {
  const incoming = parseStoredKubeconfig(kubeconfig);
  const raw = incoming?.contexts.find(context => context.name === clusterName);
  const effective = incoming?.contexts.filter(
    context => kubeconfigContextNames(context).effective === clusterName
  );
  if (!raw && effective && effective.length > 1) {
    throw new Error(`Ambiguous kubeconfig context for cluster ${clusterName}`);
  }
  const context = raw ?? effective?.[0];
  if (!context)
    return findKubeconfigByClusterName(clusterName).then(value => ({
      kubeconfig: value,
      identity: undefined,
    }));
  const identity = { raw: context.name, effective: kubeconfigContextNames(context).effective };
  const matches = {
    exact: [] as string[],
    effective: [] as { kubeconfig: string; raw: string }[],
    raw: [] as { kubeconfig: string; raw: string }[],
  };
  return visitKubeconfigRows<{ kubeconfig: string | null; identity?: typeof identity }>(
    'readonly',
    cursor => {
      if (!cursor) {
        const exact = matches.exact[0];
        if (exact) return { value: { kubeconfig: exact, identity } };
        if (matches.effective.length > 0 && matches.raw.length > 0) {
          throw new Error(`Ambiguous kubeconfig context for cluster ${clusterName}`);
        }
        if (
          matches.effective.length > 1 &&
          new Set(matches.effective.map(match => match.raw)).size > 1
        ) {
          throw new Error(`Ambiguous kubeconfig context for cluster ${clusterName}`);
        }
        if (matches.raw.length > 0 && identity.raw !== identity.effective) {
          throw new Error(`Ambiguous kubeconfig context for cluster ${clusterName}`);
        }
        const effective = matches.effective[0];
        return {
          value: {
            kubeconfig: effective?.kubeconfig ?? null,
            identity: effective ? { raw: effective.raw, effective: identity.effective } : identity,
          },
        };
      }
      const parsed = parseStoredKubeconfig(cursor.value.kubeconfig);
      if (parsed) {
        for (const candidate of parsed.contexts) {
          const candidateIdentity = {
            raw: candidate.name,
            effective: kubeconfigContextNames(candidate).effective,
          };
          if (
            candidateIdentity.raw === identity.raw &&
            candidateIdentity.effective === identity.effective
          ) {
            matches.exact.push(cursor.value.kubeconfig);
          } else if (candidateIdentity.effective === identity.effective) {
            matches.effective.push({
              kubeconfig: cursor.value.kubeconfig,
              raw: candidateIdentity.raw,
            });
          } else if (
            candidateIdentity.raw !== identity.raw &&
            (candidateIdentity.effective === clusterName ||
              candidateIdentity.effective === identity.raw)
          ) {
            matches.raw.push({ kubeconfig: cursor.value.kubeconfig, raw: candidateIdentity.raw });
          }
        }
      }
    },
    'prev'
  );
}
