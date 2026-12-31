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

import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../../lib/k8s/api/v2/ApiError';
import type { Cluster } from '../../../../lib/k8s/cluster';
import {
  getClusterStatusAccessor,
  getClusterStatusInfo,
  getConditionTooltip,
  getControlPlaneHealthyCondition,
} from '.';

const t = (key: string) => key;

function makeCluster(status?: string, source = 'cluster_inventory'): Cluster {
  const conditions = [
    { type: 'Joined', status: 'True' },
    ...(status ? [{ type: 'ControlPlaneHealthy', status }] : []),
  ];
  return { name: 'east', auth_type: '', meta_data: { source, clusterInventory: { conditions } } };
}

describe('getControlPlaneHealthyCondition', () => {
  it('finds the health condition among the others', () => {
    expect(getControlPlaneHealthyCondition(makeCluster('True'))?.type).toBe('ControlPlaneHealthy');
    expect(getControlPlaneHealthyCondition(makeCluster())).toBeNull();
  });

  it('ignores conditions on clusters from other sources', () => {
    expect(getControlPlaneHealthyCondition(makeCluster('False', 'kubeconfig'))).toBeNull();
  });

  it('handles a cluster without a condition list', () => {
    const cluster = { name: 'east', auth_type: '', meta_data: { source: 'cluster_inventory' } };
    expect(getControlPlaneHealthyCondition(cluster)).toBeNull();
  });
});

describe('cluster status', () => {
  const forbidden = new ApiError('Forbidden', { status: 403 });
  const unhealthy = 'translation|Control plane unhealthy';
  const denied = 'translation|Insufficient permissions';
  const active = 'translation|Active';

  // The cell shows an ellipsis for an unknown status, but sorting uses a readable label.
  it.each([
    ['unhealthy although it can be reached', 'False', null, 'error', unhealthy, unhealthy],
    ['unhealthy instead of the request error', 'False', forbidden, 'error', unhealthy, unhealthy],
    ['the request error although it is healthy', 'True', forbidden, 'error', denied, denied],
    ['the request error over unknown health', 'Unknown', forbidden, 'error', denied, denied],
    ['unknown health', 'Unknown', null, 'unknown', '⋯', 'translation|Unknown'],
    ['a status check in progress', 'True', undefined, 'unknown', '⋯', '⋯'],
    ['active when healthy', 'True', null, 'active', active, active],
    ['active without a health condition', undefined, null, 'active', active, active],
  ])('shows %s', (_name, health, error, kind, text, sortText) => {
    const cluster = makeCluster(health);

    expect(getClusterStatusInfo(cluster, error, t)).toMatchObject({ kind, text });
    expect(getClusterStatusAccessor(cluster, error, t)).toBe(sortText);
  });
});

describe('getConditionTooltip', () => {
  it('leaves out missing fields', () => {
    const condition = { type: 'ControlPlaneHealthy', status: 'False', reason: 'EtcdDown' };
    const lastTransitionTime = '2026-12-30T10:00:00Z';

    expect(getConditionTooltip({ ...condition, message: '', lastTransitionTime })).toBe(
      `EtcdDown\n${lastTransitionTime}`
    );
  });
});
