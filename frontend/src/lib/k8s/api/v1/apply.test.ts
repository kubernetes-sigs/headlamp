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

import { apply } from './apply';

const { clusterRequest, post, put } = vi.hoisted(() => ({
  clusterRequest: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
}));

vi.mock('./clusterRequests', () => ({ clusterRequest, post, put }));
vi.mock('./clusterApi', () => ({ getClusterDefaultNamespace: () => 'team' }));

describe('apply', () => {
  const manifest = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'settings', namespace: 'demo', resourceVersion: '7' },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    clusterRequest.mockResolvedValue({
      resources: [{ kind: 'ConfigMap', name: 'configmaps', namespaced: true }],
    });
  });

  it('omits resourceVersion on create without changing the original manifest', async () => {
    const response = { ...manifest, metadata: { ...manifest.metadata, resourceVersion: '8' } };
    post.mockResolvedValueOnce(response);

    await expect(apply(manifest, 'east')).resolves.toEqual(response);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      'api/v1/namespaces/demo/configmaps',
      { ...manifest, metadata: { name: 'settings', namespace: 'demo' } },
      true,
      { cluster: 'east' }
    );
    expect(manifest.metadata.resourceVersion).toBe('7');
    expect(put).not.toHaveBeenCalled();
  });

  it.each([403, 409])('preserves the version and dry run on update after HTTP %i', async status => {
    post.mockRejectedValueOnce({ status });
    const updated = { ...manifest, data: { key: 'value' } };
    put.mockResolvedValueOnce(updated);

    await expect(apply(manifest, 'east', { dryRun: true })).resolves.toEqual(updated);
    expect(post.mock.calls[0][0]).toBe('api/v1/namespaces/demo/configmaps?dryRun=All');
    expect(put).toHaveBeenCalledExactlyOnceWith(
      'api/v1/namespaces/demo/configmaps/settings?dryRun=All',
      manifest,
      true,
      { cluster: 'east' }
    );
  });

  it('does not attempt an update for a validation error', async () => {
    const error = { status: 422 };
    post.mockRejectedValueOnce(error);

    await expect(apply(manifest, 'east')).rejects.toBe(error);
    expect(put).not.toHaveBeenCalled();
  });

  it('reports an update failure after a conflict', async () => {
    post.mockRejectedValueOnce({ status: 409 });
    const error = new Error('Update failed');
    put.mockRejectedValueOnce(error);

    await expect(apply(manifest, 'east')).rejects.toBe(error);
  });
});
