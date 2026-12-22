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

import type Pod from '../lib/k8s/pod';
import { getDefaultContainer, resolveContainerName } from './podContainer';

const running = { running: { startedAt: '2025-01-01T00:00:00Z' } };

// The helpers only read metadata, spec and status, so a plain object is enough.
function makePod(annotations?: Record<string, string>): Pod {
  return {
    metadata: { name: 'web', namespace: 'default', annotations },
    spec: {
      // Mesh proxies such as istio-proxy can be injected ahead of the app container.
      containers: [
        { name: 'istio-proxy', image: 'proxy' },
        { name: 'app', image: 'app' },
      ],
      nodeName: 'node-1',
    },
    status: {
      phase: 'Running',
      containerStatuses: [
        { name: 'istio-proxy', ready: true, restartCount: 0, state: running },
        { name: 'app', ready: true, restartCount: 0, state: running },
      ],
    },
  } as unknown as Pod;
}

describe('getDefaultContainer', () => {
  it('uses the first running container when there is no default-container annotation', () => {
    expect(getDefaultContainer(makePod())).toBe('istio-proxy');
  });

  it('uses the container named by the kubectl.kubernetes.io/default-container annotation', () => {
    const pod = makePod({ 'kubectl.kubernetes.io/default-container': 'app' });
    expect(getDefaultContainer(pod)).toBe('app');
  });

  it('ignores a default-container annotation naming a container the pod does not have', () => {
    const pod = makePod({ 'kubectl.kubernetes.io/default-container': 'missing' });
    expect(getDefaultContainer(pod)).toBe('istio-proxy');
  });
});

describe('getDefaultContainer during pod initialization', () => {
  const crashLooping = { waiting: { reason: 'CrashLoopBackOff' } };
  const completed = { terminated: { exitCode: 0, reason: 'Completed' } };
  const podInitializing = { waiting: { reason: 'PodInitializing' } };

  function makeInitPod(
    initContainers: { name: string; restartPolicy?: string }[],
    initContainerStatuses: { name: string; state: object }[],
    appState: object = podInitializing
  ): Pod {
    return {
      metadata: { name: 'web', namespace: 'default' },
      spec: { containers: [{ name: 'app', image: 'app' }], initContainers },
      status: {
        phase: 'Pending',
        initContainerStatuses: initContainerStatuses.map(s => ({
          ...s,
          ready: false,
          restartCount: 3,
        })),
        containerStatuses: [{ name: 'app', ready: false, restartCount: 0, state: appState }],
      },
    } as unknown as Pod;
  }

  it('uses the init container the pod is stuck on when it is crash looping', () => {
    const pod = makeInitPod(
      [{ name: 'migrate' }, { name: 'wait-db' }],
      [
        { name: 'migrate', state: completed },
        { name: 'wait-db', state: crashLooping },
      ]
    );
    expect(getDefaultContainer(pod)).toBe('wait-db');
  });

  it('uses an init container that failed when the pod does not restart', () => {
    const pod = makeInitPod(
      [{ name: 'wait-db' }],
      [{ name: 'wait-db', state: { terminated: { exitCode: 1, reason: 'Error' } } }]
    );
    expect(getDefaultContainer(pod)).toBe('wait-db');
  });

  it('skips sidecar init containers, which stop with the pod', () => {
    const pod = makeInitPod(
      [{ name: 'proxy', restartPolicy: 'Always' }],
      [{ name: 'proxy', state: { terminated: { exitCode: 143, reason: 'Error' } } }],
      { terminated: { exitCode: 0, reason: 'Completed' } }
    );
    expect(getDefaultContainer(pod)).toBe('app');
  });

  it('uses the first main container once every init container has completed', () => {
    const pod = makeInitPod([{ name: 'wait-db' }], [{ name: 'wait-db', state: completed }]);
    expect(getDefaultContainer(pod)).toBe('app');
  });
});

describe('resolveContainerName', () => {
  it('prefers an explicitly requested container over the annotation', () => {
    const pod = makePod({ 'kubectl.kubernetes.io/default-container': 'app' });
    expect(resolveContainerName(pod, 'istio-proxy')).toBe('istio-proxy');
  });

  it('falls back to the annotated container when no container is requested', () => {
    const pod = makePod({ 'kubectl.kubernetes.io/default-container': 'app' });
    expect(resolveContainerName(pod, undefined)).toBe('app');
  });
});
