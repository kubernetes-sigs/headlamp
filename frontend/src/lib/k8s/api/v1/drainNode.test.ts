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
import { clusterFetch } from '../v2/fetch';
import { drainNode, drainNodeStatus } from './drainNode';

vi.mock('../v2/fetch', () => ({
  clusterFetch: vi.fn(),
}));

vi.mock('../../../../helpers/addBackstageAuthHeaders', () => ({
  addBackstageAuthHeaders: vi.fn(headers => headers),
}));

vi.mock('../../../../helpers/getHeadlampAPIHeaders', () => ({
  getHeadlampAPIHeaders: vi.fn(() => ({})),
}));

const mockClusterFetch = vi.mocked(clusterFetch);

describe('drainNode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends POST request to /drain-node and returns JSON response on success', async () => {
    const responseBody = { message: 'Drain started' };
    mockClusterFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(responseBody),
    } as unknown as Response);

    const result = await drainNode('my-cluster', 'worker-1');

    expect(mockClusterFetch).toHaveBeenCalledWith(
      '/drain-node',
      expect.objectContaining({
        cluster: 'my-cluster',
        method: 'POST',
        body: JSON.stringify({ cluster: 'my-cluster', nodeName: 'worker-1' }),
      })
    );
    expect(result).toEqual(responseBody);
  });

  it('throws the server error message when response is not ok and JSON includes message', async () => {
    mockClusterFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ message: 'Node not found' }),
    } as unknown as Response);

    await expect(drainNode('my-cluster', 'missing-node')).rejects.toThrow('Node not found');
  });

  it('throws the default error message when response is not ok and body is not valid JSON', async () => {
    mockClusterFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockRejectedValue(new SyntaxError('Unexpected token')),
    } as unknown as Response);

    await expect(drainNode('my-cluster', 'worker-1')).rejects.toThrow('Something went wrong');
  });
});

describe('drainNodeStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends GET request with encoded nodeName and returns status on success', async () => {
    const status = { id: 'success', cluster: 'my-cluster' };
    mockClusterFetch.mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(status),
    } as unknown as Response);

    const result = await drainNodeStatus('my-cluster', 'worker-1');

    expect(mockClusterFetch).toHaveBeenCalledWith(
      '/drain-node-status?nodeName=worker-1',
      expect.objectContaining({
        cluster: 'my-cluster',
        method: 'GET',
      })
    );
    expect(result).toEqual(status);
  });

  it('throws server error field when response is not ok and JSON includes error', async () => {
    mockClusterFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockResolvedValue({ error: 'Permission denied' }),
    } as unknown as Response);

    await expect(drainNodeStatus('my-cluster', 'worker-1')).rejects.toThrow('Permission denied');
  });

  it('throws default error message when response is not ok and body is invalid JSON', async () => {
    mockClusterFetch.mockResolvedValue({
      ok: false,
      json: vi.fn().mockRejectedValue(new SyntaxError('Unexpected end of JSON input')),
    } as unknown as Response);

    await expect(drainNodeStatus('my-cluster', 'worker-1')).rejects.toThrow('Something went wrong');
  });
});
