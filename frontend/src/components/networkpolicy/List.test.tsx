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

import { describe, expect, it } from 'vitest';
import NetworkPolicy, { KubeNetworkPolicy } from '../../lib/k8s/networkpolicy';
import { getNetworkPolicyType } from './List';

function makePolicy(spec: Partial<KubeNetworkPolicy['spec']>): NetworkPolicy {
  return new NetworkPolicy({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: 'test-policy',
      namespace: 'default',
      uid: '1',
      creationTimestamp: '2025-01-01T00:00:00Z',
    },
    spec: {
      podSelector: {},
      ...spec,
    },
  });
}

describe('getNetworkPolicyType', () => {
  it('derives Ingress and Egress from explicit policyTypes without rules (default-deny all)', () => {
    expect(getNetworkPolicyType(makePolicy({ policyTypes: ['Ingress', 'Egress'] }))).toBe(
      'Ingress and Egress'
    );
  });

  it('derives Ingress from explicit policyTypes without rules', () => {
    expect(getNetworkPolicyType(makePolicy({ policyTypes: ['Ingress'] }))).toBe('Ingress');
  });

  it('derives Egress from explicit policyTypes without rules', () => {
    expect(getNetworkPolicyType(makePolicy({ policyTypes: ['Egress'] }))).toBe('Egress');
  });

  it('ignores egress rules when explicit policyTypes only specifies Ingress', () => {
    expect(
      getNetworkPolicyType(
        makePolicy({
          policyTypes: ['Ingress'],
          egress: [{ ports: [], to: [] }],
        })
      )
    ).toBe('Ingress');
  });

  it('ignores ingress rules when explicit policyTypes only specifies Egress', () => {
    expect(
      getNetworkPolicyType(
        makePolicy({
          policyTypes: ['Egress'],
          ingress: [{ ports: [], from: [] }],
        })
      )
    ).toBe('Egress');
  });

  it('defaults to Ingress when policyTypes is omitted and no rules are present', () => {
    expect(getNetworkPolicyType(makePolicy({}))).toBe('Ingress');
  });

  it('defaults to Ingress when policyTypes is omitted and only ingress rules are present', () => {
    expect(getNetworkPolicyType(makePolicy({ ingress: [{ ports: [], from: [] }] }))).toBe(
      'Ingress'
    );
  });

  it('defaults to Ingress and Egress when policyTypes is omitted and egress rules are present', () => {
    expect(getNetworkPolicyType(makePolicy({ egress: [{ ports: [], to: [] }] }))).toBe(
      'Ingress and Egress'
    );
  });

  it('treats empty policyTypes as omitted per Kubernetes defaulting', () => {
    expect(getNetworkPolicyType(makePolicy({ policyTypes: [] }))).toBe('Ingress');
    expect(
      getNetworkPolicyType(makePolicy({ policyTypes: [], egress: [{ ports: [], to: [] }] }))
    ).toBe('Ingress and Egress');
  });
});
