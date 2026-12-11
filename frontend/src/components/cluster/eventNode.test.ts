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

import type { KubeEvent } from '../../lib/k8s/event';
import { getEventNode } from './eventNode';

function makeEvent(overrides: Partial<KubeEvent> = {}) {
  return {
    type: 'Warning',
    reason: 'Test',
    message: 'Test event',
    metadata: { name: 'test-event' },
    involvedObject: {
      kind: 'Pod',
      namespace: 'default',
      name: 'test-pod',
      uid: 'test-pod',
      apiVersion: 'v1',
      resourceVersion: '1',
      fieldPath: '',
    },
    ...overrides,
  } as KubeEvent;
}

describe('getEventNode', () => {
  it('prefers the involved Node name over reporting fields', () => {
    const event = makeEvent({
      involvedObject: {
        kind: 'Node',
        namespace: '',
        name: 'involved-node',
        uid: 'involved-node',
        apiVersion: 'v1',
        resourceVersion: '1',
        fieldPath: '',
      },
      source: { component: 'kubelet', host: 'legacy-host' },
      reportingComponent: 'kubelet',
      reportingInstance: 'reporting-node',
    });

    expect(getEventNode(event)).toBe('involved-node');
  });

  it('prefers the legacy source host over the reporting instance', () => {
    const event = makeEvent({
      source: { component: 'kubelet', host: 'legacy-host' },
      reportingComponent: 'kubelet',
      reportingInstance: 'reporting-node',
    });

    expect(getEventNode(event)).toBe('legacy-host');
  });

  it.each([
    ['reportingComponent', { reportingComponent: 'kubelet' }],
    ['source.component', { source: { component: 'kubelet' } }],
  ])('uses the reporting instance for kubelet events identified by %s', (_field, fields) => {
    const event = makeEvent({ ...fields, reportingInstance: 'reporting-node' });

    expect(getEventNode(event)).toBe('reporting-node');
  });

  it('returns an empty value for a non-Node event without a host or kubelet reporter', () => {
    const event = makeEvent({
      source: { component: 'horizontal-pod-autoscaler' },
      reportingComponent: 'horizontal-pod-autoscaler',
      reportingInstance: 'controller-instance',
    });

    expect(getEventNode(event)).toBe('');
  });
});
