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
  return (
    typeof context?.name === 'string' &&
    !!context.name &&
    !!context.context &&
    typeof context.context === 'object'
  );
}

function listOf<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

/** The settings Headlamp saves in a context, such as its custom name and tags. */
function headlampInfo(context: Context): Record<string, unknown> | undefined {
  const info = listOf(context.context.extensions).find(
    extension => extension?.name === 'headlamp_info'
  )?.extension as unknown;
  return info && typeof info === 'object' && !Array.isArray(info)
    ? (info as Record<string, unknown>)
    : undefined;
}

/** The name the backend lists a context under when it has no custom name. */
function plainName(name: string): string {
  return name.replace(/\//g, '--').replace(/ /g, '__');
}

/**
 * @returns The name a stored context is listed under: its custom name, if it has one, else its
 * own name as the backend lists it, so "team/prod" is listed as "team--prod".
 */
export function listedName(context: Context): string {
  const customName = headlampInfo(context)?.customName;
  return (typeof customName === 'string' && customName) || plainName(context.name);
}

function serverOf(kubeconfig: KubeconfigObject, context: Context): string | undefined {
  return listOf(kubeconfig.clusters).find(cluster => cluster?.name === context.context.cluster)
    ?.cluster?.server;
}

function userEntryOf(kubeconfig: KubeconfigObject, context: Context) {
  const { user } = context.context;
  return user ? listOf(kubeconfig.users).find(entry => entry?.name === user) : undefined;
}

/** @returns The API proxy the auth provider of a user names, or an empty string. */
function apiProxyOf(user: unknown): string {
  const provider = (
    user as { 'auth-provider'?: { config?: Record<string, unknown> } } | undefined
  )?.['auth-provider'];
  return String(provider?.config?.['api-proxy'] ?? '').trim();
}

/** Where requests for a context, and the login saved for it, are sent. */
function upstreamOf(kubeconfig: KubeconfigObject, context: Context): string {
  const proxy = apiProxyOf(userEntryOf(kubeconfig, context)?.user);
  return JSON.stringify([serverOf(kubeconfig, context), proxy]);
}

/** A browser also accepts "https:host", without the "//", which the backend does not. */
function isHttpUrl(value: unknown): boolean {
  // Anything but text would be turned into text here, and be rejected by the backend.
  if (typeof value !== 'string' || !/^https?:\/\/[^/\\?#]/i.test(value)) {
    return false;
  }
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns Whether a context has what is needed to use it: a cluster with an HTTP or HTTPS server,
 * a custom name that is text, if it has one, and the user it names, if it names one, with no
 * broken API proxy.
 */
function isComplete(kubeconfig: KubeconfigObject, context: Context): boolean {
  if (!isHttpUrl(serverOf(kubeconfig, context))) {
    return false;
  }
  // The backend rejects a context whose custom name is not text.
  const customName = headlampInfo(context)?.customName;
  if (customName !== undefined && customName !== null && typeof customName !== 'string') {
    return false;
  }
  const { cluster, user } = context.context as { cluster?: unknown; user?: unknown };
  // The backend rejects a reference that is not text.
  if (typeof cluster !== 'string') {
    return false;
  }
  if (user === undefined || user === null || user === '') {
    return true;
  }
  if (typeof user !== 'string') {
    return false;
  }
  const entry = userEntryOf(kubeconfig, context);
  if (!entry) {
    return false;
  }
  const proxy = apiProxyOf(entry.user);
  return !proxy || isHttpUrl(proxy);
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
  const usable = kubeconfig.contexts.filter(isUsableContext);
  if (!clusterID) {
    const listed = usable.find(context => listedName(context) === clusterName);
    if (listed) {
      return { context: listed, exact: true };
    }
    // A renamed context also answers to its original name.
    const original = usable.find(
      context =>
        context.name === clusterName ||
        (headlampInfo(context)?.customName as unknown) === clusterName
    );
    return original && { context: original, exact: false };
  }
  const { matchingKubeconfig, matchingContext } = findMatchingContexts(
    clusterName,
    { ...kubeconfig, contexts: usable },
    clusterID
  );
  const context = matchingContext ?? matchingKubeconfig;
  return context && { context, exact: true };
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
      // A stored copy is not validated, and the backend rejects a custom name that is not text.
      const { customName, ...info } = headlampInfo(copy) ?? {};
      Object.assign(kept, info, typeof customName === 'string' ? { customName } : {});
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

/** @returns The contexts that picks accepts, with the kubeconfigs they are in. */
function contextsWhere(encoded: string[], picks: (context: Context) => boolean) {
  return encoded.flatMap(value => {
    const kubeconfig = parseKubeconfig(value);
    return (kubeconfig?.contexts ?? [])
      .filter(context => isUsableContext(context) && picks(context))
      .map(context => ({ kubeconfig: kubeconfig!, context }));
  });
}

/** @returns The names the contexts of stored kubeconfigs are listed under. */
export function listedNames(stored: string[]): Set<string> {
  return new Set(contextsWhere(stored, () => true).map(({ context }) => listedName(context)));
}

/**
 * Works out what storing a kubeconfig would do, by running replaceOlderContexts on copies of the
 * stored rows. Nothing is written.
 *
 * @param encoded - The base64 encoded kubeconfig about to be stored.
 * @param stored - The stored kubeconfigs. Ones that cannot be read are skipped.
 * @returns The listed names whose cluster would be reached somewhere else, the listed names
 * that a stored context which would not be replaced already has, and the listed names that more
 * than one context of the kubeconfig has.
 */
export function previewReplacement(encoded: string, stored: string[]) {
  const rows = stored.map(kubeconfig => {
    const row = {
      value: { kubeconfig },
      deleted: false,
      update(value: { kubeconfig: string }) {
        row.value = value;
      },
      delete() {
        row.deleted = true;
      },
    };
    return row;
  });
  const incoming = parseKubeconfig(replaceOlderContexts(encoded, rows));
  const surviving = rows.filter(row => !row.deleted).map(row => row.value.kubeconfig);

  const changingUpstream: string[] = [];
  const taken: string[] = [];
  const duplicated: string[] = [];
  const seen = new Set<string>();
  for (const next of incoming?.contexts ?? []) {
    if (!incoming || !isUsableContext(next)) continue;
    const name = listedName(next);
    // Requests for the name reach the first of them, and the list shows the last. This includes
    // contexts that are not complete, as the backend can still select one of them.
    if (seen.has(name) && !duplicated.includes(name)) {
      duplicated.push(name);
    }
    seen.add(name);
    // A context that cannot be used is still listed, so it must not hide one that can.
    const complete = isComplete(incoming, next);
    const namesakes = contextsWhere(surviving, context => listedName(context) === name);
    const clashes = namesakes.some(old => complete || isComplete(old.kubeconfig, old.context));
    if (clashes && !taken.includes(name)) {
      taken.push(name);
    }
    if (!complete) continue;
    let previous = contextsWhere(stored, context => listedName(context) === name);
    if (previous.length === 0) {
      // A login saved under this name can then only be from before a context was renamed.
      previous = contextsWhere(stored, context => plainName(context.name) === name);
    }
    const upstream = upstreamOf(incoming, next);
    if (previous.some(old => upstreamOf(old.kubeconfig, old.context) !== upstream)) {
      changingUpstream.push(name);
    }
  }
  return { changingUpstream, taken, duplicated };
}

/** @returns Why a kubeconfig cannot be stored because of the names it would be listed under. */
export function nameConflict({ taken, duplicated }: ReturnType<typeof previewReplacement>) {
  if (duplicated.length > 0) {
    return `The kubeconfig lists more than one cluster as: ${duplicated.join(', ')}`;
  }
  if (taken.length > 0) {
    // Requests for a name that two clusters are listed under would only ever reach one of them.
    return `Another stored cluster is already listed as: ${taken.join(', ')}`;
  }
  return undefined;
}
