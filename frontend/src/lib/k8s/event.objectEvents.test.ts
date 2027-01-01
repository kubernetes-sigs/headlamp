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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from './api/v1/clusterRequests';
import Event from './event';
import type { KubeObject } from './KubeObject';

vi.mock('.', () => ({ ResourceClasses: {} }));
vi.mock('./KubeObject', () => ({ KubeObject: class {} }));
vi.mock('./api/v1/clusterRequests', () => ({ request: vi.fn() }));

function object(
  uid?: string,
  namespace: string | undefined = 'default',
  kind = namespace ? 'Pod' : 'Node'
): KubeObject {
  return {
    metadata: { name: 'same-name', namespace, uid },
    kind,
    cluster: 'test-cluster',
  } as KubeObject;
}

describe('Event.objectEvents resource identity', () => {
  beforeEach(() => {
    vi.mocked(request).mockReset();
    vi.mocked(request).mockResolvedValue({ items: [] });
  });

  it('selects a namespaced resource by UID as well as name and kind', async () => {
    await Event.objectEvents(object('current-uid'));
    expect(request).toHaveBeenCalledWith(
      '/api/v1/namespaces/default/events',
      { cluster: 'test-cluster' },
      true,
      true,
      expect.objectContaining({
        fieldSelector: expect.stringContaining('involvedObject.uid=current-uid'),
      })
    );
  });

  it('does not return events for an earlier resource with the same name', async () => {
    const oldEvent = { involvedObject: { uid: 'old-uid' } };
    const currentEvent = { involvedObject: { uid: 'current-uid' } };
    vi.mocked(request).mockImplementation(async (_path, _params, _logout, _cluster, query) => ({
      items: query?.fieldSelector?.includes('involvedObject.uid=current-uid')
        ? [currentEvent]
        : [oldEvent, currentEvent],
    }));
    await expect(Event.objectEvents(object('current-uid'))).resolves.toEqual([currentEvent]);
  });

  it('also scopes cluster-level resource events by UID', async () => {
    await Event.objectEvents(object('pv-uid', '', 'PersistentVolume'));
    expect(request).toHaveBeenCalledWith(
      '/api/v1/events',
      { cluster: 'test-cluster' },
      true,
      true,
      expect.objectContaining({
        fieldSelector: expect.stringContaining('involvedObject.uid=pv-uid'),
      })
    );
  });

  it('does not select Node events by UID, because the kubelet does not always set the real one', async () => {
    await Event.objectEvents(object('node-uid', ''));
    expect(request).toHaveBeenCalledWith(
      '/api/v1/events',
      { cluster: 'test-cluster' },
      true,
      true,
      {
        fieldSelector: 'involvedObject.kind=Node,involvedObject.name=same-name',
        limit: Event.maxLimit,
      }
    );
  });

  it('keeps kubelet Node events and leaves out those of an earlier Node', async () => {
    // Up to Kubernetes 1.34 the kubelet sets the node name as the UID, from 1.35 no UID, and
    // from 1.37 the Node's real UID once it knows it.
    const kubeletEvent = { involvedObject: { uid: 'same-name' } };
    const kubeletEventWithoutUid = { involvedObject: { uid: undefined } };
    const controllerEvent = { involvedObject: { uid: 'node-uid' } };
    const oldNodeEvent = { involvedObject: { uid: 'old-uid' } };
    vi.mocked(request).mockImplementation(async (_path, _params, _logout, _cluster, query) => ({
      items: [kubeletEvent, kubeletEventWithoutUid, controllerEvent, oldNodeEvent].filter(
        event =>
          !query?.fieldSelector?.includes('involvedObject.uid=') ||
          query.fieldSelector.includes(`involvedObject.uid=${event.involvedObject.uid}`)
      ),
    }));

    await expect(Event.objectEvents(object('node-uid', ''))).resolves.toEqual([
      kubeletEvent,
      kubeletEventWithoutUid,
      controllerEvent,
    ]);
  });

  it('keeps fresh events that still carry the old UID after the Node was recreated', async () => {
    // The kubelet caches the Node's UID and doesn't refresh it (kubernetes/kubernetes#139921).
    const node = object('new-uid', '');
    node.metadata.creationTimestamp = '2026-11-02T10:00:00Z';
    const fresh = { involvedObject: { uid: 'old-uid' }, lastTimestamp: '2026-11-02T10:05:00Z' };
    const freshSeries = {
      involvedObject: { uid: 'old-uid' },
      series: { lastObservedTime: '2026-11-02T11:00:00.000000Z' },
    };
    const stale = { involvedObject: { uid: 'old-uid' }, lastTimestamp: '2026-11-02T09:00:00Z' };
    vi.mocked(request).mockResolvedValue({ items: [fresh, freshSeries, stale] });

    await expect(Event.objectEvents(node)).resolves.toEqual([fresh, freshSeries]);
  });

  it('keeps the UID selector for a custom resource that is also of kind Node', async () => {
    const custom = object('custom-uid', '');
    custom.jsonData = { apiVersion: 'example.com/v1' } as any;

    await Event.objectEvents(custom);

    expect(request).toHaveBeenCalledWith(
      '/api/v1/events',
      { cluster: 'test-cluster' },
      true,
      true,
      expect.objectContaining({
        fieldSelector: expect.stringContaining('involvedObject.uid=custom-uid'),
      })
    );
  });

  it('leaves out events of a custom resource of kind Node from a core Node lookup', async () => {
    const node = object('node-uid', '');
    node.metadata.creationTimestamp = '2026-11-02T10:00:00Z';
    const kubelet = { involvedObject: { kind: 'Node', apiVersion: 'v1' } };
    const kubeletNoVersion = { involvedObject: { kind: 'Node' } };
    const custom = {
      involvedObject: { kind: 'Node', apiVersion: 'example.com/v1', uid: 'custom-uid' },
      lastTimestamp: '2026-11-02T10:05:00Z',
    };
    vi.mocked(request).mockResolvedValue({ items: [kubelet, kubeletNoVersion, custom] });

    await expect(Event.objectEvents(node)).resolves.toEqual([kubelet, kubeletNoVersion]);
  });

  it('keeps name-based lookup for incomplete references without a UID', async () => {
    await Event.objectEvents(object());
    expect(request).toHaveBeenCalledWith(
      '/api/v1/namespaces/default/events',
      { cluster: 'test-cluster' },
      true,
      true,
      {
        fieldSelector:
          'involvedObject.kind=Pod,involvedObject.name=same-name,involvedObject.namespace=default',
        limit: Event.maxLimit,
      }
    );
  });
});
