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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clusterRequest } from './clusterRequests';
import { metrics } from './metricsApi';

vi.mock('./clusterRequests', () => ({ clusterRequest: vi.fn() }));
vi.mock('../../../cluster', () => ({ getCluster: () => 'demo' }));
vi.mock('../../../../helpers/debugVerbose', () => ({ isDebugVerbose: () => false }));

describe('overlapping metrics polls', () => {
  const url = '/apis/metrics.k8s.io/v1beta1/nodes';
  const older = { items: [{ usage: { cpu: '100m' } }] };
  const newer = { items: [{ usage: { cpu: '500m' } }] };
  const onMetrics = vi.fn();
  const onError = vi.fn();
  let cancel: () => void;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.resetAllMocks();
  });

  afterEach(() => {
    cancel?.();
    vi.useRealTimers();
  });

  async function startOverlappingPolls() {
    let finishFirst!: (value: typeof older) => void;
    let failFirst!: (error: Error) => void;
    const first = new Promise<typeof older>((resolve, reject) => {
      finishFirst = resolve;
      failFirst = reject;
    });
    vi.mocked(clusterRequest).mockReturnValueOnce(first);
    cancel = await metrics(url, onMetrics, onError);
    await vi.advanceTimersByTimeAsync(10000);
    expect(clusterRequest).toHaveBeenCalledTimes(2);
    return { finishFirst, failFirst };
  }

  it('keeps the newer sample when the first poll finishes last', async () => {
    vi.mocked(clusterRequest).mockResolvedValue(newer);
    const { finishFirst } = await startOverlappingPolls();
    finishFirst(older);
    await vi.advanceTimersByTimeAsync(0);
    expect(onMetrics.mock.calls).toEqual([[newer.items]]);
  });

  it('ignores an older error after a newer sample', async () => {
    vi.mocked(clusterRequest).mockResolvedValue(newer);
    const { failFirst } = await startOverlappingPolls();
    failFirst(new Error('old request failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onMetrics).toHaveBeenCalledWith(newer.items);
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps the newer error when the first poll succeeds late', async () => {
    const error = new Error('new request failed');
    vi.mocked(clusterRequest).mockRejectedValue(error);
    const { finishFirst } = await startOverlappingPolls();
    finishFirst(older);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(error);
    expect(onMetrics).not.toHaveBeenCalled();
  });

  it('delivers a completed sample while the next poll is pending', async () => {
    vi.mocked(clusterRequest).mockReturnValue(new Promise(() => {}));
    const { finishFirst } = await startOverlappingPolls();
    finishFirst(older);
    await vi.advanceTimersByTimeAsync(0);
    expect(onMetrics).toHaveBeenCalledWith(older.items);
  });
});
