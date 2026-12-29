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
  rememberClusterConnectionCapability,
  resetPreparedClusterConnections,
} from '../../../preparedClusterConnection';
import {
  ensureClusterConnectionCapability,
  resetConnectionCapabilityBootstrapForTesting,
} from './connectionCapability';
import { clusterFetch } from './fetch';

rstest.mock('./fetch', () => ({
  clusterFetch: testRunner.fn(),
}));

describe('ensureClusterConnectionCapability', () => {
  const cluster = 'cluster-a';
  const kubeconfig = 'replacement-kubeconfig';
  const capability = `connection-${'a'.repeat(64)}`;

  beforeEach(() => {
    testRunner.clearAllMocks();
    resetPreparedClusterConnections();
    resetConnectionCapabilityBootstrapForTesting();
  });

  it('revalidates an accepted capability before reuse', async () => {
    rememberClusterConnectionCapability(cluster, kubeconfig, capability);
    testRunner.mocked(clusterFetch).mockResolvedValue(
      new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'cookie' },
      })
    );

    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).resolves.toBe(capability);
    expect(clusterFetch).toHaveBeenCalledOnce();
  });

  it('bootstraps the capability for the exact accepted kubeconfig', async () => {
    testRunner.mocked(clusterFetch).mockImplementation(async () => {
      rememberClusterConnectionCapability(cluster, kubeconfig, capability);
      return new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'cookie' },
      });
    });

    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).resolves.toBe(capability);
    expect(clusterFetch).toHaveBeenCalledWith('multiplexer-auth', {
      cluster,
      method: 'POST',
    });
  });

  it('fails closed when a shared stored connection is not assigned a capability', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(
      new Response(null, {
        headers: {
          'X-Headlamp-Multiplexer-Auth': 'cookie',
          'X-Headlamp-Connection-Capability': capability,
        },
      })
    );

    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).rejects.toThrow(
      `The accepted connection capability for ${cluster} is unavailable.`
    );
  });

  it('retains local token-cookie routing without a shared capability', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(
      new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'cookie' },
      })
    );

    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).resolves.toBeUndefined();
  });

  it('retains legacy desktop routing when the bootstrap did not select cookies', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(
      new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'backend' },
      })
    );

    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).resolves.toBeUndefined();
    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).resolves.toBeUndefined();
    expect(clusterFetch).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent bootstraps for the same accepted connection', async () => {
    let resolveBootstrap!: (value: Response) => void;
    testRunner
      .mocked(clusterFetch)
      .mockReturnValueOnce(
        new Promise(resolve => (resolveBootstrap = resolve)) as Promise<Response>
      );

    const first = ensureClusterConnectionCapability(cluster, kubeconfig);
    const second = ensureClusterConnectionCapability(cluster, kubeconfig);
    resolveBootstrap(
      new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'backend' },
      })
    );

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(clusterFetch).toHaveBeenCalledOnce();
  });

  it('invalidates cached bootstrap resolution after a credential change', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(
      new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'backend' },
      })
    );

    await ensureClusterConnectionCapability(cluster, kubeconfig);
    window.dispatchEvent(new CustomEvent('headlamp-credentials-changed', { detail: { cluster } }));
    await ensureClusterConnectionCapability(cluster, kubeconfig);

    expect(clusterFetch).toHaveBeenCalledTimes(2);
  });

  it('invalidates a cached accepted capability after the owner changes', async () => {
    const oldCapability = `connection-${'b'.repeat(64)}`;
    rememberClusterConnectionCapability(cluster, kubeconfig, oldCapability);
    testRunner.mocked(clusterFetch).mockResolvedValueOnce(
      new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'cookie' },
      })
    );
    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).resolves.toBe(
      oldCapability
    );
    expect(clusterFetch).toHaveBeenCalledOnce();
    testRunner.mocked(clusterFetch).mockImplementation(async () => {
      rememberClusterConnectionCapability(cluster, kubeconfig, capability);
      return new Response(null, {
        headers: { 'X-Headlamp-Multiplexer-Auth': 'cookie' },
      });
    });

    window.dispatchEvent(new CustomEvent('headlamp-credentials-changed', { detail: { cluster } }));

    await expect(ensureClusterConnectionCapability(cluster, kubeconfig)).resolves.toBe(capability);
    expect(clusterFetch).toHaveBeenCalledTimes(2);
  });
});
