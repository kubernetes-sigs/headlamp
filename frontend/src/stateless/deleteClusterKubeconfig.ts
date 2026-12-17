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
import {
  findMatchingContexts,
  getContextCustomName,
  removeContextsFromKubeconfig,
} from './kubeconfigOps';
import { visitKubeconfigRows } from './visitKubeconfigRows';

/**
 * Deletes a stateless context, retaining other contexts and referenced clusters/users.
 * @returns The original encoded kubeconfig, or null if no context matched.
 */
export async function deleteClusterKubeconfig(
  clusterName: string,
  clusterID?: string
): Promise<string | null> {
  let deletedKubeconfig: string | null = null;
  let firstError: unknown;

  return visitKubeconfigRows<string | null>('readwrite', cursor => {
    if (!cursor) {
      if (deletedKubeconfig !== null) {
        return { value: deletedKubeconfig };
      }
      if (firstError !== undefined) {
        throw firstError;
      }
      return { value: null };
    }

    const row = cursor.value;
    const kubeconfig64 = row.kubeconfig;
    let parsed: KubeconfigObject;
    let contextName: string | undefined;

    try {
      parsed = jsyaml.load(decodeBase64(kubeconfig64)) as KubeconfigObject;
      const { matchingKubeconfig, matchingContext } = findMatchingContexts(
        clusterName,
        parsed,
        clusterID
      );
      if (!matchingKubeconfig && !matchingContext) {
        return;
      }
      contextName = matchingContext?.name ?? matchingKubeconfig?.name;
    } catch (error) {
      if (firstError === undefined) {
        firstError = error;
      }
      return;
    }

    const pruned = removeContextsFromKubeconfig(parsed, context =>
      clusterID
        ? context.context?.clusterID === clusterID && context.name === contextName
        : context.name === contextName ||
          context.name === clusterName ||
          getContextCustomName(context) === clusterName
    );
    if (!pruned.removed) {
      return;
    }

    if (pruned.kubeconfig.contexts.length === 0) {
      cursor.delete();
    } else {
      cursor.update({ ...row, kubeconfig: encodeBase64(jsyaml.dump(pruned.kubeconfig)) });
    }

    if (deletedKubeconfig === null) {
      deletedKubeconfig = kubeconfig64;
    }
  });
}
