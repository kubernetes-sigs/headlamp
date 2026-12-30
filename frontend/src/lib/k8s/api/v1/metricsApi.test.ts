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
import { isDebugVerbose } from '../../../../helpers/debugVerbose';
import { getCluster } from '../../../cluster';
import { clusterRequest } from './clusterRequests';
import { metrics } from './metricsApi';

vi.mock('../../../../helpers/debugVerbose', () => ({ isDebugVerbose: vi.fn() }));
vi.mock('../../../cluster', () => ({ getCluster: vi.fn() }));
vi.mock('./clusterRequests', () => ({ clusterRequest: vi.fn() }));

const url = '/apis/metrics.k8s.io/v1beta1/nodes';
const nodeMetrics = [{ metadata: { name: 'node-1' }, usage: { cpu: '100m', memory: '1Gi' } }];

describe('metrics', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.mocked(getCluster).mockReturnValue('current-cluster');
    vi.mocked(clusterRequest).mockResolvedValue({ items: nodeMetrics });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('requests metrics immediately and then every 10 seconds', async () => {
    const onMetrics = vi.fn();
    const cancel = await metrics(url, onMetrics);
    expect(clusterRequest).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(9999);
    expect(clusterRequest).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(clusterRequest).toHaveBeenCalledTimes(2);
    expect(onMetrics).toHaveBeenCalledTimes(2);

    cancel();
  });

  it('stops polling after it is cancelled', async () => {
    const cancel = await metrics(url, vi.fn());
    await vi.advanceTimersByTimeAsync(10000);
    expect(clusterRequest).toHaveBeenCalledTimes(2);

    cancel();
    await vi.advanceTimersByTimeAsync(30000);

    expect(clusterRequest).toHaveBeenCalledTimes(2);
  });

  it('keeps polling after a request fails', async () => {
    const error = new Error('metrics unavailable');
    vi.mocked(clusterRequest).mockRejectedValueOnce(error);
    const onMetrics = vi.fn();
    const onError = vi.fn();

    const cancel = await metrics(url, onMetrics, onError);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(onMetrics).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10000);
    expect(onMetrics).toHaveBeenCalledExactlyOnceWith(nodeMetrics);
    expect(onError).toHaveBeenCalledTimes(1);

    cancel();
  });

  it('passes on the whole response when it has no items', async () => {
    vi.mocked(clusterRequest).mockResolvedValue(nodeMetrics[0]);
    const onMetrics = vi.fn();

    const cancel = await metrics(url, onMetrics);
    await vi.advanceTimersByTimeAsync(0);

    expect(onMetrics).toHaveBeenCalledExactlyOnceWith(nodeMetrics[0]);
    cancel();
  });

  it('uses the given cluster, or the current cluster by default', async () => {
    const cancelGiven = await metrics(url, vi.fn(), undefined, 'other-cluster');
    expect(clusterRequest).toHaveBeenLastCalledWith(url, { cluster: 'other-cluster' });
    cancelGiven();

    const cancelDefault = await metrics(url, vi.fn());
    expect(clusterRequest).toHaveBeenLastCalledWith(url, { cluster: 'current-cluster' });
    cancelDefault();
  });

  it('keeps polling after a failure without an onError handler', async () => {
    vi.mocked(clusterRequest).mockRejectedValue(new Error('metrics unavailable'));
    const onMetrics = vi.fn();

    const cancel = await metrics(url, onMetrics);
    await vi.advanceTimersByTimeAsync(0);
    expect(clusterRequest).toHaveBeenCalledTimes(1);
    expect(onMetrics).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10000);
    expect(clusterRequest).toHaveBeenCalledTimes(2);
    expect(onMetrics).not.toHaveBeenCalled();

    cancel();
  });

  it('logs the error only when debug verbose is enabled', async () => {
    const error = new Error('metrics unavailable');
    vi.mocked(clusterRequest).mockRejectedValue(error);
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});

    vi.mocked(isDebugVerbose).mockReturnValue(false);
    const cancelQuiet = await metrics(url, vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(isDebugVerbose).toHaveBeenCalledWith('k8s/apiProxy@metrics');
    expect(debug).not.toHaveBeenCalled();
    cancelQuiet();

    vi.mocked(isDebugVerbose).mockReturnValue(true);
    const cancelVerbose = await metrics(url, vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(debug).toHaveBeenCalledExactlyOnceWith('k8s/apiProxy@metrics', { err: error, url });
    cancelVerbose();
  });
});
