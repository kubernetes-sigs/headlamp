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
import { decodeBase64, encodeBase64 } from '../helpers/base64';
import type { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { findMatchingContexts } from '.';
import type { KubeconfigRow } from './visitKubeconfigRows';

type Context = KubeconfigObject['contexts'][number];

/** @returns The decoded kubeconfig, or null if it cannot be read as one with contexts. */
export function parseKubeconfig(encoded: string): KubeconfigObject | null {
  try {
    const parsed = jsyaml.load(decodeBase64(encoded)) as KubeconfigObject;
    return Array.isArray(parsed?.contexts) ? parsed : null;
  } catch {
    return null;
  }
}

// Stored kubeconfigs are not validated, so nothing inside the context list can be relied on.

/** @returns Whether a context has the name and body needed to compare it with others. */
export function isUsableContext(context: Context | null | undefined): context is Context {
  return !!context?.name && !!context.context;
}

function listOf<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

/** The settings Headlamp saves in a context, such as its custom name and tags. */
function headlampInfo(context: Context): Record<string, unknown> | undefined {
  return listOf(context.context.extensions).find(extension => extension?.name === 'headlamp_info')
    ?.extension as Record<string, unknown> | undefined;
}

/** @returns The name a stored context is listed under: its custom name, if it has one. */
export function listedName(context: Context): string {
  return (headlampInfo(context)?.customName as string) || context.name;
}

function serverOf(kubeconfig: KubeconfigObject, context: Context): string | undefined {
  return listOf(kubeconfig.clusters).find(cluster => cluster?.name === context.context.cluster)
    ?.cluster?.server;
}

function isHttpUrl(value: string | undefined): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value ?? '').protocol);
  } catch {
    return false;
  }
}

/**
 * @returns Whether a context has what is needed to use it: a cluster with an HTTP or HTTPS server,
 * and the user it names, if it names one.
 */
function isComplete(kubeconfig: KubeconfigObject, context: Context): boolean {
  const { user } = context.context;
  return (
    isHttpUrl(serverOf(kubeconfig, context)) &&
    (!user || listOf(kubeconfig.users).some(entry => entry?.name === user))
  );
}

/**
 * Finds the context a cluster name or ID refers to in a stored kubeconfig. An exact match is one
 * by ID, or by the name the context is listed under. A renamed context also matches its original
 * name, but only inexactly, so that it is used only if no cluster is listed under that name.
 */
export function matchContext(
  kubeconfig: KubeconfigObject,
  clusterName: string,
  clusterID?: string
) {
  if (!clusterID) {
    const listed = kubeconfig.contexts.find(
      context => isUsableContext(context) && listedName(context) === clusterName
    );
    if (listed) {
      return { context: listed, exact: true };
    }
  }
  const { matchingKubeconfig, matchingContext } = findMatchingContexts(
    clusterName,
    kubeconfig,
    clusterID
  );
  const context = matchingContext ?? matchingKubeconfig;
  return context && { context, exact: !!clusterID };
}

/**
 * Removes contexts from the kubeconfig in an IndexedDB row, along with the clusters and users
 * that no remaining context uses. The row is deleted once it has no contexts left.
 */
export function removeContextsFromRow(
  row: KubeconfigRow,
  kubeconfig: KubeconfigObject,
  removed: Context[]
) {
  kubeconfig.contexts = kubeconfig.contexts.filter(context => !removed.includes(context));
  if (removed.some(context => context?.name === kubeconfig['current-context'])) {
    const nextContext = kubeconfig.contexts[0]?.name;
    if (nextContext) {
      kubeconfig['current-context'] = nextContext;
    } else {
      Reflect.deleteProperty(kubeconfig, 'current-context');
    }
  }
  // Clusters and users are named separately, so one of each can share a name.
  const usedClusters = new Set(kubeconfig.contexts.map(c => c?.context?.cluster));
  const usedUsers = new Set(kubeconfig.contexts.map(c => c?.context?.user));
  if (Array.isArray(kubeconfig.clusters)) {
    kubeconfig.clusters = kubeconfig.clusters.filter(c => usedClusters.has(c?.name));
  }
  if (Array.isArray(kubeconfig.users)) {
    kubeconfig.users = kubeconfig.users.filter(u => usedUsers.has(u?.name));
  }
  if (kubeconfig.contexts.length === 0) {
    row.delete();
  } else {
    row.update({ ...row.value, kubeconfig: encodeBase64(jsyaml.dump(kubeconfig)) });
  }
}

/**
 * Removes the older copies of the contexts in a kubeconfig that is about to be stored.
 *
 * Copies have the same context name. If any of them points at the same server, the cluster being
 * set again is the one they are listed as, so a renamed cluster is recognised and a cluster of
 * another server that has the original name is left alone. Otherwise the server has changed, and
 * the cluster is the one listed under the incoming name. An incoming context that is not complete
 * replaces nothing. A kept custom name is dropped if another incoming context is listed under it.
 *
 * @param encoded - The base64 encoded kubeconfig about to be stored.
 * @returns The kubeconfig to store. It is the incoming one, with the settings Headlamp saved in
 * the copies it replaces. Its own settings win.
 */
export function replaceOlderContexts(encoded: string, rows: KubeconfigRow[]): string {
  const incoming = parseKubeconfig(encoded);
  const replacing =
    incoming?.contexts.filter(
      context => isUsableContext(context) && isComplete(incoming, context)
    ) ?? [];
  if (!incoming || replacing.length === 0) return encoded;

  const stored = rows.flatMap(row => {
    const kubeconfig = parseKubeconfig(row.value.kubeconfig);
    return kubeconfig ? [{ row, kubeconfig }] : [];
  });
  const removed = new Set<Context>();
  let changed = false;

  for (const next of replacing) {
    const namesakes = stored.flatMap(({ kubeconfig }) =>
      kubeconfig.contexts
        .filter(copy => isUsableContext(copy) && copy.name === next.name)
        .map(copy => ({ copy, server: serverOf(kubeconfig, copy) }))
    );
    const server = serverOf(incoming, next);
    const sameServer = namesakes.filter(namesake => namesake.server === server);
    const targets = new Set(sameServer.map(({ copy }) => listedName(copy)));
    // A name the kubeconfig brings itself would otherwise still lead to an older copy. An empty
    // one is such a name too: it resets the cluster to its context name.
    if (sameServer.length === 0 || typeof headlampInfo(next)?.customName === 'string') {
      targets.add(listedName(next));
    }

    // This includes every copy of the same server.
    const copies = namesakes.map(({ copy }) => copy).filter(copy => targets.has(listedName(copy)));
    const kept: Record<string, unknown> = {};
    for (const copy of copies) {
      removed.add(copy);
      Object.assign(kept, headlampInfo(copy));
    }

    // Two clusters listed under one name could not be told apart.
    const nameIsTaken = incoming.contexts.some(
      other => other !== next && isUsableContext(other) && listedName(other) === kept.customName
    );
    if (nameIsTaken) {
      delete kept.customName;
    }

    if (Object.keys(kept).length > 0) {
      const others = listOf(next.context.extensions).filter(
        extension => extension?.name !== 'headlamp_info'
      );
      next.context.extensions = [
        ...others,
        { name: 'headlamp_info', extension: { ...kept, ...headlampInfo(next) } },
      ];
      changed = true;
    }
  }

  for (const { row, kubeconfig } of stored) {
    const copies = kubeconfig.contexts.filter(context => removed.has(context));
    if (copies.length > 0) {
      removeContextsFromRow(row, kubeconfig, copies);
    }
  }
  return changed ? encodeBase64(jsyaml.dump(incoming)) : encoded;
}
