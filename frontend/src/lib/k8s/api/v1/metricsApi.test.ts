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

import { getCluster } from '../../../cluster';
import { clusterRequest } from './clusterRequests';
import { metrics } from './metricsApi';

rs.mock('../../../cluster', () => ({ getCluster: testRunner.fn() }));
rs.mock('./clusterRequests', () => ({ clusterRequest: testRunner.fn() }));

const url = '/apis/metrics.k8s.io/v1beta1/nodes';
const nodeMetrics = [{ metadata: { name: 'node-1' }, usage: { cpu: '100m', memory: '1Gi' } }];

describe('metrics', () => {
  beforeEach(() => {
    testRunner.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    testRunner.mocked(getCluster).mockReturnValue('current-cluster');
    testRunner.mocked(clusterRequest).mockResolvedValue({ items: nodeMetrics });
  });

  afterEach(() => {
    testRunner.useRealTimers();
    testRunner.resetAllMocks();
  });

  it('requests metrics immediately and then every 10 seconds', async () => {
    const onMetrics = testRunner.fn();
    const cancel = await metrics(url, onMetrics);
    expect(clusterRequest).toHaveBeenCalledTimes(1);

    await testRunner.advanceTimersByTimeAsync(9999);
    expect(clusterRequest).toHaveBeenCalledTimes(1);

    await testRunner.advanceTimersByTimeAsync(1);
    expect(clusterRequest).toHaveBeenCalledTimes(2);
    expect(onMetrics).toHaveBeenCalledTimes(2);

    cancel();
  });

  it('stops polling after it is cancelled', async () => {
    const cancel = await metrics(url, testRunner.fn());
    await testRunner.advanceTimersByTimeAsync(10000);
    expect(clusterRequest).toHaveBeenCalledTimes(2);

    cancel();
    await testRunner.advanceTimersByTimeAsync(30000);

    expect(clusterRequest).toHaveBeenCalledTimes(2);
  });

  it('keeps polling after a request fails', async () => {
    const error = new Error('metrics unavailable');
    testRunner.mocked(clusterRequest).mockRejectedValueOnce(error);
    const onMetrics = testRunner.fn();
    const onError = testRunner.fn();

    const cancel = await metrics(url, onMetrics, onError);
    await testRunner.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(onMetrics).not.toHaveBeenCalled();

    await testRunner.advanceTimersByTimeAsync(10000);
    expect(onMetrics).toHaveBeenCalledExactlyOnceWith(nodeMetrics);
    expect(onError).toHaveBeenCalledTimes(1);

    cancel();
  });

  it('passes on the whole response when it has no items', async () => {
    testRunner.mocked(clusterRequest).mockResolvedValue(nodeMetrics[0]);
    const onMetrics = testRunner.fn();

    const cancel = await metrics(url, onMetrics);
    await testRunner.advanceTimersByTimeAsync(0);

    expect(onMetrics).toHaveBeenCalledExactlyOnceWith(nodeMetrics[0]);
    cancel();
  });

  it('uses the given cluster, or the current cluster by default', async () => {
    const cancelGiven = await metrics(url, testRunner.fn(), undefined, 'other-cluster');
    expect(clusterRequest).toHaveBeenLastCalledWith(url, { cluster: 'other-cluster' });
    cancelGiven();

    const cancelDefault = await metrics(url, testRunner.fn());
    expect(clusterRequest).toHaveBeenLastCalledWith(url, { cluster: 'current-cluster' });
    cancelDefault();
  });
});
