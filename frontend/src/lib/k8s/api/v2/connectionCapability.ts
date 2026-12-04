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

import {
  getClusterConnectionCapability,
  invalidateClusterConnectionCapabilities,
} from '../../../preparedClusterConnection';
import { clusterFetch } from './fetch';

export const BACKEND_CONNECTION_PROTOCOL = 'headlamp.backend.connection.k8s.io';

const bootstrapResolutions = new Map<
  string,
  { kubeconfig: string; promise: Promise<string | undefined> }
>();

if (typeof window !== 'undefined') {
  window.addEventListener('headlamp-credentials-changed', event => {
    const cluster = (event as CustomEvent<{ cluster?: string }>).detail?.cluster;
    invalidateClusterConnectionCapabilities(cluster);
    if (cluster) bootstrapResolutions.delete(cluster);
    else bootstrapResolutions.clear();
  });
}

/** Ensures shared-mode transports have an explicit capability for this kubeconfig. */
export async function ensureClusterConnectionCapability(
  cluster: string,
  kubeconfig: string
): Promise<string | undefined> {
  const cached = bootstrapResolutions.get(cluster);
  if (cached?.kubeconfig === kubeconfig) return cached.promise;

  const promise = (async () => {
    const response = await clusterFetch('multiplexer-auth', {
      cluster,
      method: 'POST',
    });
    const capability = getClusterConnectionCapability(cluster, kubeconfig);
    if (
      response.headers.get('X-Headlamp-Multiplexer-Auth') === 'cookie' &&
      response.headers.has('X-Headlamp-Connection-Capability') &&
      capability === undefined
    ) {
      throw new Error(`The accepted connection capability for ${cluster} is unavailable.`);
    }

    return capability;
  })();
  bootstrapResolutions.set(cluster, { kubeconfig, promise });
  const clear = () => {
    if (bootstrapResolutions.get(cluster)?.promise === promise) {
      bootstrapResolutions.delete(cluster);
    }
  };
  void promise.then(clear, clear);

  return promise;
}

export function resetConnectionCapabilityBootstrapForTesting() {
  bootstrapResolutions.clear();
}
