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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../v2/ApiError';
import { clusterRequest } from './clusterRequests';
import { metrics } from './metricsApi';

vi.mock('./clusterRequests', () => ({
  clusterRequest: vi.fn(),
}));

describe('metrics', () => {
  afterEach(() => vi.clearAllMocks());

  // A metrics failure is grouped with the list failures of its cluster, so it has to say
  // which cluster refused it.
  it('reports the cluster a failed request was sent to', async () => {
    vi.mocked(clusterRequest).mockRejectedValue(new ApiError('Forbidden', { status: 403 }));
    const onError = vi.fn();

    const cancel = await metrics('/apis/metrics.k8s.io/v1beta1/nodes', vi.fn(), onError, 'c1');
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    cancel();

    expect(onError.mock.calls[0][0]).toMatchObject({ status: 403, cluster: 'c1' });
  });
});
