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
import { encodeBase64 } from '../helpers/base64';
import type { KubeconfigObject } from '../lib/k8s/kubeconfig';
import { findMatchingContexts, parseStoredKubeconfig } from './findMatchingContexts';
import { visitKubeconfigRows } from './visitKubeconfigRows';

/** Removes only the exact row inserted by a rejected SDK import. */
export function removeStatelessClusterKubeconfigRow(
  id: number,
  kubeconfig: string
): Promise<boolean> {
  return visitKubeconfigRows<boolean>('readwrite', cursor => {
    if (!cursor) return { value: false };
    if (cursor.primaryKey !== id) return;
    if (cursor.value.kubeconfig !== kubeconfig) return { value: false };
    cursor.delete();
    return { value: true };
  });
}

/**
 * Deletes a stateless context, retaining other contexts and referenced clusters/users.
 * An optional replacement is added in the same transaction as the deletion. If the expected
 * document changed since lookup, a replacement re-resolves the context in the write transaction.
 * @returns The encoded kubeconfig that contained the deleted context, or null if none matched.
 */
export async function deleteClusterKubeconfig(
  clusterName: string,
  clusterID?: string,
  includeRawAliases = false,
  expectedKubeconfig?: string,
  expectedContext?: { raw: string; effective: string },
  replacement?: { kubeconfig: string; assertActive: () => void; signal?: AbortSignal }
): Promise<string | null> {
  let fallback:
    | {
        key: IDBValidKey;
        row: { kubeconfig: string };
        parsed: KubeconfigObject;
        contextName: string;
      }
    | undefined;

  const removeContext = (
    parsed: KubeconfigObject,
    contextName: string,
    remove: () => void,
    update: (kubeconfig: string) => void
  ) => {
    parsed.contexts = (parsed.contexts || []).filter(context => context.name !== contextName);
    if (parsed['current-context'] === contextName) {
      const nextContext = parsed.contexts[0]?.name;
      if (nextContext) {
        parsed['current-context'] = nextContext;
      } else {
        Reflect.deleteProperty(parsed, 'current-context');
      }
    }
    const remainingRefs = new Set<string>(
      parsed.contexts.flatMap(c => {
        const refs: string[] = [];
        if (c.context.cluster) refs.push(c.context.cluster);
        if (c.context.user) refs.push(c.context.user);
        return refs;
      })
    );
    if (parsed.clusters) {
      parsed.clusters = parsed.clusters.filter(c => remainingRefs.has(c.name));
    }
    if (parsed.users) {
      parsed.users = parsed.users.filter(u => remainingRefs.has(u.name));
    }
    if (parsed.contexts.length === 0) {
      remove();
    } else {
      update(encodeBase64(jsyaml.dump(parsed)));
    }
  };

  return visitKubeconfigRows<string | null>(
    'readwrite',
    (cursor, store) => {
      if (!cursor) {
        if (fallback) {
          const { key, row, parsed, contextName } = fallback;
          removeContext(
            parsed,
            contextName,
            () => store.delete(key),
            kubeconfig => store.put({ ...row, kubeconfig })
          );
          if (replacement) store.add({ kubeconfig: replacement.kubeconfig });
          return { value: row.kubeconfig };
        }
        if (replacement) store.add({ kubeconfig: replacement.kubeconfig });
        return { value: null };
      }
      const row = cursor.value;
      const kubeconfig64 = row.kubeconfig;
      const isExpectedDocument =
        expectedKubeconfig === undefined || kubeconfig64 === expectedKubeconfig;
      if (!isExpectedDocument && (!replacement || fallback)) return;
      const parsed = parseStoredKubeconfig(kubeconfig64);
      if (!parsed) return;
      const { matchingKubeconfig, matchingContext } = findMatchingContexts(
        clusterName,
        parsed,
        clusterID,
        includeRawAliases,
        expectedContext
      );
      const contextName = matchingContext?.name ?? matchingKubeconfig?.name;
      if (!contextName) return;
      if (!isExpectedDocument) {
        // Another replacement may have rewritten the shared row since lookup. Prefer the
        // original document if it still exists, otherwise resolve the context in this transaction.
        fallback = { key: cursor.primaryKey, row, parsed, contextName };
        return;
      }
      removeContext(
        parsed,
        contextName,
        () => cursor.delete(),
        kubeconfig => cursor.update({ ...row, kubeconfig })
      );
      if (replacement) store.add({ kubeconfig: replacement.kubeconfig });
      return { value: kubeconfig64 };
    },
    'prev',
    replacement
  );
}
