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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCluster } from '../../../cluster';
import { ApiError } from './ApiError';
import { clusterFetch } from './fetch';
import { type KubeNodeSummaryStats, nodeSummaryStats } from './nodeSummaryApi';

vi.mock('../../../cluster', () => ({
  getCluster: vi.fn(),
}));

vi.mock('./fetch', () => ({
  clusterFetch: vi.fn(),
}));

function makeJsonResponse(data: KubeNodeSummaryStats) {
  return {
    json: vi.fn().mockResolvedValue(data),
  } as unknown as Response;
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('nodeSummaryStats', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.mocked(getCluster).mockReset();
    vi.mocked(clusterFetch).mockReset();
    vi.mocked(getCluster).mockReturnValue('default-cluster');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns a no-op cancel function when nodeName is empty', async () => {
    const onStats = vi.fn();
    const cancel = await nodeSummaryStats('', onStats);

    expect(clusterFetch).not.toHaveBeenCalled();
    expect(onStats).not.toHaveBeenCalled();
    expect(() => cancel()).not.toThrow();
  });

  it('fetches encoded node summary stats immediately and polls every 10 seconds', async () => {
    const initialStats: KubeNodeSummaryStats = {
      node: { fs: { availableBytes: 500, capacityBytes: 1000, usedBytes: 500 } },
    };
    const nextStats: KubeNodeSummaryStats = {
      node: { fs: { availableBytes: 400, capacityBytes: 1000, usedBytes: 600 } },
    };

    vi.mocked(clusterFetch)
      .mockResolvedValueOnce(makeJsonResponse(initialStats))
      .mockResolvedValueOnce(makeJsonResponse(nextStats));

    const onStats = vi.fn();
    const cancel = await nodeSummaryStats('worker/node-1', onStats, undefined, 'prod-cluster');
    await flushPromises();

    expect(clusterFetch).toHaveBeenCalledTimes(1);
    expect(clusterFetch).toHaveBeenCalledWith('/api/v1/nodes/worker%2Fnode-1/proxy/stats/summary', {
      cluster: 'prod-cluster',
    });
    expect(onStats).toHaveBeenCalledWith(initialStats);

    vi.advanceTimersByTime(10000);
    await flushPromises();

    expect(clusterFetch).toHaveBeenCalledTimes(2);
    expect(onStats).toHaveBeenCalledWith(nextStats);

    cancel();
  });

  it('falls back to getCluster() when cluster argument is omitted', async () => {
    vi.mocked(clusterFetch).mockResolvedValueOnce(makeJsonResponse({}));
    const onStats = vi.fn();

    const cancel = await nodeSummaryStats('node-a', onStats);
    await flushPromises();

    expect(clusterFetch).toHaveBeenCalledWith('/api/v1/nodes/node-a/proxy/stats/summary', {
      cluster: 'default-cluster',
    });

    cancel();
  });

  it('invokes onError when clusterFetch rejects', async () => {
    const apiError = new ApiError('Forbidden', { status: 403 });
    vi.mocked(clusterFetch).mockRejectedValueOnce(apiError);

    const onStats = vi.fn();
    const onError = vi.fn();
    const cancel = await nodeSummaryStats('node-a', onStats, onError, 'prod');
    await flushPromises();

    expect(onStats).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(apiError);

    cancel();
  });

  it('does not invoke onStats or onError after cancel() is called while a request is in flight', async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    vi.mocked(clusterFetch).mockImplementation(
      () =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
        })
    );

    const onStats = vi.fn();
    const onError = vi.fn();
    const cancel = await nodeSummaryStats('node-a', onStats, onError, 'prod');

    expect(resolveFetch).toBeDefined();
    cancel();
    resolveFetch!(makeJsonResponse({ node: { fs: { usedBytes: 123 } } }));
    await flushPromises();

    expect(onStats).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    vi.advanceTimersByTime(20000);
    await flushPromises();
    expect(clusterFetch).toHaveBeenCalledTimes(1);
  });

  it('does not invoke onStats or onError if an in-flight request rejects after cancel()', async () => {
    let rejectFetch: ((reason?: unknown) => void) | undefined;
    vi.mocked(clusterFetch).mockImplementation(
      () =>
        new Promise<Response>((_, reject) => {
          rejectFetch = reject;
        })
    );

    const onStats = vi.fn();
    const onError = vi.fn();
    const cancel = await nodeSummaryStats('node-a', onStats, onError, 'prod');

    expect(rejectFetch).toBeDefined();
    cancel();
    rejectFetch!(new Error('request failed after cancel'));
    await Promise.resolve();
    await Promise.resolve();

    expect(onStats).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('skips overlapping poll ticks while a previous request is still in flight', async () => {
    let resolveFirst: ((value: Response) => void) | undefined;
    vi.mocked(clusterFetch)
      .mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce(makeJsonResponse({ node: { fs: { usedBytes: 200 } } }));

    const onStats = vi.fn();
    const cancel = await nodeSummaryStats('node-a', onStats, undefined, 'prod');

    expect(resolveFirst).toBeDefined();

    // Advance 10s while the first request is still pending
    vi.advanceTimersByTime(10000);
    await flushPromises();
    expect(clusterFetch).toHaveBeenCalledTimes(1);

    // Complete the first request, then the next 10s tick should poll normally
    resolveFirst!(makeJsonResponse({ node: { fs: { usedBytes: 100 } } }));
    await flushPromises();
    expect(onStats).toHaveBeenCalledWith({ node: { fs: { usedBytes: 100 } } });

    vi.advanceTimersByTime(10000);
    await flushPromises();
    expect(clusterFetch).toHaveBeenCalledTimes(2);
    expect(onStats).toHaveBeenCalledWith({ node: { fs: { usedBytes: 200 } } });

    cancel();
  });
});
