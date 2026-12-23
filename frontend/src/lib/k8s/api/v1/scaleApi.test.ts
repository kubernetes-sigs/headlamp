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
import type { KubeMetadata } from '../../KubeMetadata';
import { clusterRequest, patch, put } from './clusterRequests';
import { apiScaleFactory } from './scaleApi';

vi.mock('../../../cluster', () => ({
  getCluster: vi.fn(),
}));

vi.mock('./clusterRequests', () => ({
  clusterRequest: vi.fn(),
  patch: vi.fn(),
  put: vi.fn(),
}));

const mockGetCluster = vi.mocked(getCluster);
const mockClusterRequest = vi.mocked(clusterRequest);
const mockPatch = vi.mocked(patch);
const mockPut = vi.mocked(put);

describe('apiScaleFactory', () => {
  const apiRoot = '/apis/apps/v1';
  const resource = 'deployments';
  const scaleApi = apiScaleFactory(apiRoot, resource);
  const metadata: KubeMetadata = {
    name: 'my-deploy',
    namespace: 'default',
    uid: '123',
    creationTimestamp: '2025-01-01T00:00:00Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCluster.mockReturnValue('fallback-cluster');
  });

  describe('get', () => {
    it('calls clusterRequest with explicit cluster name', async () => {
      mockClusterRequest.mockResolvedValue({ spec: { replicas: 3 } });

      const result = await scaleApi.get('default', 'my-deploy', 'my-cluster');

      expect(mockClusterRequest).toHaveBeenCalledWith(
        '/apis/apps/v1/namespaces/default/deployments/my-deploy/scale',
        { cluster: 'my-cluster' }
      );
      expect(result).toEqual({ spec: { replicas: 3 } });
    });

    it('falls back to getCluster() when clusterName is omitted', async () => {
      mockClusterRequest.mockResolvedValue({ spec: { replicas: 2 } });

      await scaleApi.get('kube-system', 'coredns');

      expect(mockGetCluster).toHaveBeenCalled();
      expect(mockClusterRequest).toHaveBeenCalledWith(
        '/apis/apps/v1/namespaces/kube-system/deployments/coredns/scale',
        { cluster: 'fallback-cluster' }
      );
    });

    it('falls back to empty string when getCluster() returns null/empty', async () => {
      mockGetCluster.mockReturnValue(null);
      mockClusterRequest.mockResolvedValue({});

      await scaleApi.get('default', 'my-deploy');

      expect(mockClusterRequest).toHaveBeenCalledWith(
        '/apis/apps/v1/namespaces/default/deployments/my-deploy/scale',
        { cluster: '' }
      );
    });
  });

  describe('put', () => {
    it('calls put with built scale URL, body, and explicit cluster', async () => {
      const body = { kind: 'Scale', metadata, spec: { replicas: 5 } };
      mockPut.mockResolvedValue(body);

      const result = await scaleApi.put(body, 'prod-cluster');

      expect(mockPut).toHaveBeenCalledWith(
        '/apis/apps/v1/namespaces/default/deployments/my-deploy/scale',
        body,
        undefined,
        { cluster: 'prod-cluster' }
      );
      expect(result).toEqual(body);
    });

    it('falls back to getCluster() when clusterName is omitted', async () => {
      const body = { kind: 'Scale', metadata, spec: { replicas: 1 } };
      mockPut.mockResolvedValue(body);

      await scaleApi.put(body);

      expect(mockPut).toHaveBeenCalledWith(
        '/apis/apps/v1/namespaces/default/deployments/my-deploy/scale',
        body,
        undefined,
        { cluster: 'fallback-cluster' }
      );
    });
  });

  describe('patch', () => {
    it('calls patch with built scale URL, body, autoExtract=false, and explicit cluster', async () => {
      const body = { spec: { replicas: 4 } };
      mockPatch.mockResolvedValue(body);

      const result = await scaleApi.patch(body, metadata, 'staging-cluster');

      expect(mockPatch).toHaveBeenCalledWith(
        '/apis/apps/v1/namespaces/default/deployments/my-deploy/scale',
        body,
        false,
        { cluster: 'staging-cluster' }
      );
      expect(result).toEqual(body);
    });

    it('falls back to getCluster() when clusterName is omitted', async () => {
      const body = { spec: { replicas: 0 } };
      mockPatch.mockResolvedValue(body);

      await scaleApi.patch(body, metadata);

      expect(mockPatch).toHaveBeenCalledWith(
        '/apis/apps/v1/namespaces/default/deployments/my-deploy/scale',
        body,
        false,
        { cluster: 'fallback-cluster' }
      );
    });
  });
});
