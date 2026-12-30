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

import PersistentVolumeClaim from '../../../lib/k8s/persistentVolumeClaim';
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
    ['Bound', 'success'],
    ['Pending', 'warning'],
    ['Lost', 'error'],
    [undefined, 'success'],
  ])('reports a PersistentVolumeClaim in phase %s as %s', (phase, expected) => {
    const claim = new PersistentVolumeClaim({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: { name: 'data', namespace: 'default', uid: '2' },
      spec: {},
      ...(phase && { status: { phase } }),
    } as any);

    expect(getStatus(claim)).toBe(expected);
    expect(getGraphNodeStatus({ kubeObject: claim })).toBe(expected);
  });
});
