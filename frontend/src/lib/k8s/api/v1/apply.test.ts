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
import type { KubeObjectInterface } from '../../KubeObject';
import { apply } from './apply';
import { getClusterDefaultNamespace } from './clusterApi';
import { resourceDefToApiFactory } from './factories';

vi.mock('../../../cluster', () => ({
  getCluster: vi.fn(),
}));

vi.mock('./clusterApi', () => ({
  getClusterDefaultNamespace: vi.fn(),
}));

vi.mock('./factories', () => ({
  resourceDefToApiFactory: vi.fn(),
}));

describe('apply', () => {
  const sampleResource: KubeObjectInterface = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: 'test-cm',
      uid: '123',
      creationTimestamp: '2025-01-01T00:00:00Z',
      resourceVersion: '1',
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getClusterDefaultNamespace).mockReturnValue('default');
  });

  it('uses the cluster captured before async discovery for POST even if active cluster changes', async () => {
    let currentCluster = 'cluster-a';
    vi.mocked(getCluster).mockImplementation(() => currentCluster);

    const postMock = vi.fn().mockResolvedValue(sampleResource);
    const putMock = vi.fn();

    vi.mocked(resourceDefToApiFactory).mockImplementation(async () => {
      // Simulate navigating to another cluster during async API discovery
      currentCluster = 'cluster-b';
      return {
        isNamespaced: true,
        post: postMock,
        put: putMock,
      } as any;
    });

    await apply(sampleResource);

    expect(resourceDefToApiFactory).toHaveBeenCalledWith(expect.any(Object), 'cluster-a');
    expect(getClusterDefaultNamespace).toHaveBeenCalledWith('cluster-a');
    expect(postMock).toHaveBeenCalledWith(expect.any(Object), {}, 'cluster-a');
    expect(putMock).not.toHaveBeenCalled();
  });

  it('uses the cluster captured before async discovery for fallback PUT on 409 conflict', async () => {
    let currentCluster = 'cluster-a';
    vi.mocked(getCluster).mockImplementation(() => currentCluster);

    const postMock = vi.fn().mockRejectedValue({ status: 409 });
    const putMock = vi.fn().mockResolvedValue(sampleResource);

    vi.mocked(resourceDefToApiFactory).mockImplementation(async () => {
      // Simulate navigating to another cluster during async API discovery
      currentCluster = 'cluster-b';
      return {
        isNamespaced: true,
        post: postMock,
        put: putMock,
      } as any;
    });

    await apply(sampleResource);

    expect(resourceDefToApiFactory).toHaveBeenCalledWith(expect.any(Object), 'cluster-a');
    expect(postMock).toHaveBeenCalledWith(expect.any(Object), {}, 'cluster-a');
    expect(putMock).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ resourceVersion: '1' }),
      }),
      {},
      'cluster-a'
    );
  });
});
