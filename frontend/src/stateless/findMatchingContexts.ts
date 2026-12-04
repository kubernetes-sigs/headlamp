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

import type { KubeconfigObject } from '../lib/k8s/kubeconfig';

/** Normalizes a raw kubeconfig context to the name exposed by the backend. */
export function normalizeKubeconfigContextName(name: string) {
  return name.replace(/\//g, '--').replace(/ /g, '__');
}

/** Returns every raw, normalized, or custom name represented by one context. */
export function kubeconfigContextNames(context: KubeconfigObject['contexts'][number]) {
  const customName = context.context.extensions?.find(
    extension => extension.name === 'headlamp_info'
  )?.extension.customName;
  const effective = customName || normalizeKubeconfigContextName(context.name);
  return {
    aliases: [effective],
    mutationAliases: [context.name, effective],
    effective,
    customName: customName || undefined,
  };
}

/**
 * Finds the kubeconfig and context with the matching cluster name or custom name in headlamp_info.
 */
export function findMatchingContexts(
  clusterName: string,
  parsedKubeconfig: KubeconfigObject,
  clusterID?: string,
  includeRawAliases = false
) {
  let matchingContext;
  let matchingKubeconfig;

  if (clusterID) {
    const source = parsedKubeconfig.contexts.find(
      context => context.context.clusterID === clusterID
    )?.context.source;

    if (source === 'kubeconfig') {
      matchingKubeconfig = parsedKubeconfig.contexts.find(
        context => context.context.clusterID === clusterID
      );
    }
  } else {
    matchingContext = parsedKubeconfig.contexts.find(context => {
      const names = kubeconfigContextNames(context);
      return (
        names.aliases.includes(clusterName) ||
        (includeRawAliases && names.mutationAliases.includes(clusterName))
      );
    });
    matchingKubeconfig = matchingContext;
  }

  return { matchingKubeconfig, matchingContext };
}
