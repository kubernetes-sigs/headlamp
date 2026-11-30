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
import { decodeBase64 } from '../helpers/base64';
import { KubeconfigObject } from '../lib/k8s/kubeconfig';
import {
  isUsableContext,
  listedName,
  matchContext,
  removeContextsFromRow,
} from './kubeconfigContexts';
import { editKubeconfigRows, type KubeconfigRow } from './visitKubeconfigRows';

/**
 * Deletes a stateless context from the rows of one edit, retaining other contexts and referenced
 * clusters/users. Every stored copy listed under the same name is deleted, or one of them would be
 * used next.
 * @returns The original encoded kubeconfig, or null if no context matched.
 */
export function deleteContextFromRows(
  rows: KubeconfigRow[],
  clusterName: string,
  clusterID?: string,
  onDeleted?: (listedName: string) => void
): string | null {
  let unreadable: { error: unknown } | undefined;
  const stored = rows
    .filter(row => !row.deleted)
    .flatMap(row => {
      try {
        const original = row.value.kubeconfig;
        const parsed = jsyaml.load(decodeBase64(original)) as KubeconfigObject;
        const match = matchContext(parsed, clusterName, clusterID);
        return [{ row, original, parsed, match }];
      } catch (error) {
        // A row that cannot be read must not stop the deletion.
        unreadable ??= { error };
        return [];
      }
    });

  const found = stored.find(entry => entry.match?.exact) ?? stored.find(entry => entry.match);
  if (!found?.match) {
    if (unreadable) {
      throw unreadable.error;
    }
    return null;
  }

  const target = found.match.context;
  const name = listedName(target);
  for (const { row, parsed, match } of stored) {
    const contexts = Array.isArray(parsed?.contexts) ? parsed.contexts : [];
    const doomed = contexts.filter(context => {
      if (clusterID) {
        return !!match && context.name === match.context.name;
      }
      return context === target || (isUsableContext(context) && listedName(context) === name);
    });
    if (doomed.length > 0) {
      doomed.filter(isUsableContext).forEach(context => onDeleted?.(listedName(context)));
      removeContextsFromRow(row, parsed, doomed);
    }
  }
  return found.original;
}

/**
 * Deletes a stateless context, retaining other contexts and referenced clusters/users. Every
 * stored copy listed under the same name is deleted, or one of them would be used next.
 * @param onDeleted - Called with the listed name of each context that is deleted, which is not
 * clusterName when a renamed cluster is deleted by its original name.
 * @returns The original encoded kubeconfig, or null if no context matched.
 */
export async function deleteClusterKubeconfig(
  clusterName: string,
  clusterID?: string,
  onDeleted?: (listedName: string) => void
): Promise<string | null> {
  return editKubeconfigRows<string | null>(rows =>
    deleteContextFromRows(rows, clusterName, clusterID, onDeleted)
  );
}
