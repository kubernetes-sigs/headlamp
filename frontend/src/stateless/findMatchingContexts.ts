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

import * as jsyaml from 'js-yaml';
import { decodeBase64 } from '../helpers/base64';
import type { KubeconfigObject } from '../lib/k8s/kubeconfig';

const warnedInvalidDocuments = new Set<string>();

/** Parses stored contexts before any matching, warning once for invalid documents. */
export function parseStoredKubeconfig(kubeconfig: string): KubeconfigObject | undefined {
  try {
    const parsed = jsyaml.load(decodeBase64(kubeconfig)) as KubeconfigObject;
    if (!Array.isArray(parsed?.contexts)) throw new Error('Kubeconfig has no contexts');
    for (const context of parsed.contexts) {
      if (
        !context ||
        typeof context.name !== 'string' ||
        !context.name ||
        !context.context ||
        typeof context.context !== 'object' ||
        Array.isArray(context.context)
      ) {
        throw new Error('Kubeconfig has an invalid context');
      }
    }
    return parsed;
  } catch (error) {
    if (!warnedInvalidDocuments.has(kubeconfig)) {
      warnedInvalidDocuments.add(kubeconfig);
      if (warnedInvalidDocuments.size > 8) {
        warnedInvalidDocuments.delete(warnedInvalidDocuments.values().next().value!);
      }
      console.warn('Skipping invalid stored kubeconfig during cluster lookup:', error);
    }
    return undefined;
  }
}

/** Normalizes a raw kubeconfig context to the name exposed by the backend. */
export function normalizeKubeconfigContextName(name: string) {
  return name.replace(/\//g, '--').replace(/ /g, '__');
}

/** Returns every raw, normalized, or custom name represented by one context. */
export function kubeconfigContextNames(context: {
  name: string;
  context: {
    extensions?: Array<{ name?: string; extension?: { customName?: unknown } }>;
  };
}) {
  const extensions = context.context.extensions;
  // Match backend/pkg/kubeconfig/kubeconfig.go: last headlamp_info entry with an extension field wins.
  let extension: { customName?: unknown } | undefined;
  if (Array.isArray(extensions)) {
    for (const entry of extensions) {
      if (
        entry?.name === 'headlamp_info' &&
        Object.prototype.hasOwnProperty.call(entry, 'extension')
      ) {
        extension = entry.extension;
      }
    }
  }
  const customName = typeof extension?.customName === 'string' ? extension.customName : undefined;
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
  includeRawAliases = false,
  expectedContext?: { raw: string; effective: string }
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
  } else if (expectedContext) {
    matchingContext = parsedKubeconfig.contexts.find(
      context =>
        context.name === expectedContext.raw &&
        kubeconfigContextNames(context).effective === expectedContext.effective
    );
    matchingKubeconfig = matchingContext;
  } else {
    matchingContext = parsedKubeconfig.contexts.find(context =>
      kubeconfigContextNames(context).aliases.includes(clusterName)
    );
    if (!matchingContext && includeRawAliases) {
      matchingContext = parsedKubeconfig.contexts.find(context =>
        kubeconfigContextNames(context).mutationAliases.includes(clusterName)
      );
    }
    matchingKubeconfig = matchingContext;
  }

  return { matchingKubeconfig, matchingContext };
}
