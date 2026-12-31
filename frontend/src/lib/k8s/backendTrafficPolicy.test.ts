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
import { createRouteURL } from '../router';
import BackendTrafficPolicy from './backendTrafficPolicy';

describe('BackendTrafficPolicy', () => {
  const policy = new BackendTrafficPolicy(
    {
      kind: 'XBackendTrafficPolicy',
      apiVersion: 'gateway.networking.x-k8s.io/v1alpha1',
      metadata: { name: 'retry', namespace: 'shop', uid: 'retry', creationTimestamp: '' },
      spec: { targetRefs: [] },
    },
    'cluster-a'
  );

  it('links to its list and details pages', () => {
    expect(createRouteURL(policy.listRoute, { cluster: 'cluster-a' })).toBe(
      '/c/cluster-a/backendtrafficpolicies'
    );
    expect(
      createRouteURL(policy.detailsRoute, {
        cluster: 'cluster-a',
        namespace: 'shop',
        name: 'retry',
      })
    ).toBe('/c/cluster-a/backendtrafficpolicy/shop/retry');
  });
});
