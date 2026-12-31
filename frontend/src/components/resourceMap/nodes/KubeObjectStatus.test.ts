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

import Node from '../../../lib/k8s/node';
import Pod from '../../../lib/k8s/pod';
import { getGraphNodeStatus, getStatus } from './KubeObjectStatus';

function makePod(status?: Record<string, unknown>) {
  return new Pod({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'test-pod', namespace: 'default', uid: '1' },
    spec: { containers: [] },
    ...(status && { status }),
  } as any);
}

function makeNode(conditions?: { type: string; status: string }[]) {
  return new Node({
    apiVersion: 'v1',
    kind: 'Node',
    metadata: { name: 'test-node', uid: '2' },
    spec: {},
    status: { conditions },
  } as any);
}

describe('KubeObjectStatus', () => {
  it('treats a pod without status as healthy until Kubernetes reports otherwise', () => {
    const pod = makePod();

    expect(getStatus(pod)).toBe('success');
    expect(getGraphNodeStatus({ kubeObject: pod })).toBe('success');
  });

  it('treats a running pod without conditions as not ready', () => {
    expect(getStatus(makePod({ phase: 'Running' }))).toBe('warning');
  });

  it('treats a succeeded pod without conditions as healthy', () => {
    expect(getStatus(makePod({ phase: 'Succeeded' }))).toBe('success');
  });

  it.each([
    ['True', 'success'],
    ['False', 'error'],
    ['Unknown', 'error'],
  ])('reports a node with Ready=%s as %s', (status, expected) => {
    const node = makeNode([
      { type: 'MemoryPressure', status: 'False' },
      { type: 'Ready', status },
    ]);

    expect(getStatus(node)).toBe(expected);
  });

  it('treats a node without conditions as not ready', () => {
    expect(getStatus(makeNode())).toBe('error');
  });
});
