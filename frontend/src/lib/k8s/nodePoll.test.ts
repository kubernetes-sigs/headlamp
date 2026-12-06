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
import { disconnectCluster } from '../../helpers/clusterAutoConnect';
import { clusterRequest } from './api/v1/clusterRequests';
import { metrics } from './api/v1/metricsApi';
import { clusterFetch } from './api/v2/fetch';
import { nodeSummaryStats } from './api/v2/nodeSummaryApi';

vi.mock('./api/v1/clusterRequests', () => ({
  clusterRequest: vi.fn(),
  request: vi.fn().mockResolvedValue({}),
}));

vi.mock('./api/v2/fetch', () => ({
  clusterFetch: vi.fn(),
}));

describe('node polling connection lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(clusterRequest).mockResolvedValue({ items: [] });
    vi.mocked(clusterFetch).mockResolvedValue({
      json: vi.fn().mockResolvedValue({}),
    } as unknown as Response);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('cancels metrics polling for the explicit target cluster', async () => {
    const error = vi.fn();
    const cancel = await metrics('/apis/metrics.k8s.io/v1beta1/nodes', vi.fn(), error, 'metrics-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(clusterRequest).toHaveBeenCalledTimes(1);

    disconnectCluster('metrics-a');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(clusterRequest).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    cancel();
  });

  it('cancels summary polling for the explicit target cluster', async () => {
    const error = vi.fn();
    const cancel = await nodeSummaryStats('node-a', vi.fn(), error, 'summary-a');
    await vi.advanceTimersByTimeAsync(0);
    expect(clusterFetch).toHaveBeenCalledTimes(1);

    disconnectCluster('summary-a');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(clusterFetch).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    cancel();
  });
});
