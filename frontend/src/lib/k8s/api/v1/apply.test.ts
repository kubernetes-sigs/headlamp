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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCluster } from '../../../cluster';
import { apply } from './apply';
import { getClusterDefaultNamespace } from './clusterApi';
import { resourceDefToApiFactory } from './factories';

vi.mock('../../../cluster', () => ({ getCluster: vi.fn() }));
vi.mock('./clusterApi', () => ({ getClusterDefaultNamespace: vi.fn() }));
vi.mock('./factories', () => ({ resourceDefToApiFactory: vi.fn() }));

const manifest = {
  apiVersion: 'v1',
  kind: 'ConfigMap',
  metadata: { name: 'config', resourceVersion: '123' },
};
const post = vi.fn();
const put = vi.fn();

function mockDiscovery() {
  vi.mocked(resourceDefToApiFactory).mockImplementationOnce(async (_body, clusterName) => {
    // Simulate discovery selecting its target before navigation, then completing later.
    const discoveryCluster = clusterName || getCluster();
    expect(discoveryCluster).toBe('cluster-a');
    await Promise.resolve();
    vi.mocked(getCluster).mockReturnValue('cluster-b');
    return { isNamespaced: true, post, put } as unknown as Awaited<
      ReturnType<typeof resourceDefToApiFactory>
    >;
  });
}

describe('apply cluster selection', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getCluster).mockReturnValue('cluster-a');
    vi.mocked(getClusterDefaultNamespace).mockImplementation(cluster => `${cluster}-ns`);
    post.mockResolvedValue(manifest);
    put.mockResolvedValue(manifest);
    mockDiscovery();
  });

  it('keeps the initial cluster for discovery, namespace and POST', async () => {
    await apply(manifest);

    expect(getClusterDefaultNamespace).toHaveBeenCalledWith('cluster-a');
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { name: 'config', namespace: 'cluster-a-ns' },
      }),
      {},
      'cluster-a'
    );
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps the initial cluster for a dry-run conflict fallback', async () => {
    post.mockRejectedValueOnce({ status: 409 });
    await apply(manifest, undefined, { dryRun: true });

    expect(post).toHaveBeenCalledWith(expect.any(Object), { dryRun: 'All' }, 'cluster-a');
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { name: 'config', namespace: 'cluster-a-ns', resourceVersion: '123' },
      }),
      { dryRun: 'All' },
      'cluster-a'
    );
  });

  it('preserves an explicitly supplied cluster when the selected route differs', async () => {
    vi.mocked(getCluster).mockReturnValue('other-cluster');
    await apply(manifest, 'cluster-a');

    expect(getClusterDefaultNamespace).toHaveBeenCalledWith('cluster-a');
    expect(post).toHaveBeenCalledWith(expect.any(Object), {}, 'cluster-a');
  });
});
