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

import { describe, expect, it, vi } from 'vitest';
import { KubeObjectClass, KubeObjectInterface } from '../../KubeObject';
import { KubeList, KubeListUpdateEvent } from './KubeList';

class MockKubeObject implements KubeObjectInterface {
  apiVersion = 'v1';
  kind = 'MockKubeObject';
  metadata: any = {
    uid: 'mock-uid',
    resourceVersion: '1',
  };

  constructor(data: Partial<KubeObjectInterface>) {
    Object.assign(this, data);
  }
}

const cluster = 'cluster-name';

describe('KubeList.applyUpdate', () => {
  const itemClass = MockKubeObject as unknown as KubeObjectClass;
  const initialList: KubeList<any> = {
    kind: 'MockKubeList',
    apiVersion: 'v1',
    items: [
      { apiVersion: 'v1', kind: 'MockKubeObject', metadata: { uid: '1', resourceVersion: '1' } },
    ],
    metadata: {
      resourceVersion: '1',
    },
  };

  it('should add a new item on ADDED event', () => {
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'ADDED',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { uid: '2', resourceVersion: '2' },
      },
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(updatedList.items).toHaveLength(2);
    expect(updatedList.items[1].metadata.uid).toBe('2');
    expect(updatedList.items[1] instanceof MockKubeObject).toBe(true);
  });

  it('should modify an existing item on MODIFIED event', () => {
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'MODIFIED',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { uid: '1', resourceVersion: '2' },
      },
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(updatedList.items).toHaveLength(1);
    expect(updatedList.items[0].metadata.resourceVersion).toBe('2');
    expect(updatedList.items[0] instanceof MockKubeObject).toBe(true);
  });

  it('should keep pagination metadata when applying watch updates', () => {
    const paginatedList: KubeList<any> = {
      ...initialList,
      metadata: {
        resourceVersion: '1',
        continue: 'continue-token',
        remainingItemCount: 10,
      },
    };
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'MODIFIED',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { uid: '1', resourceVersion: '2' },
      },
    };

    const updatedList = KubeList.applyUpdate(paginatedList, updateEvent, itemClass, cluster);

    expect(updatedList.metadata).toEqual({
      resourceVersion: '2',
      continue: 'continue-token',
      remainingItemCount: 10,
    });
  });

  it('should add a new item on MODIFIED event', () => {
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'MODIFIED',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { uid: '3', resourceVersion: '3' },
      },
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(updatedList.items).toHaveLength(2);
    expect(updatedList.items[1].metadata.uid).toBe('3');
    expect(updatedList.items[1] instanceof MockKubeObject).toBe(true);
  });

  it('should delete an existing item on DELETED event', () => {
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'DELETED',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { uid: '1', resourceVersion: '2' },
      },
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(updatedList.items).toHaveLength(0);
  });

  it('advances the cursor without changing items on BOOKMARK', () => {
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'BOOKMARK',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { resourceVersion: '9' },
      },
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(updatedList.items).toEqual(initialList.items);
    expect(updatedList.metadata.resourceVersion).toBe('9');
  });

  it('advances large opaque resource versions without numeric rounding', () => {
    const list = {
      ...initialList,
      metadata: { resourceVersion: '9007199254740992' },
    };
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'BOOKMARK',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { resourceVersion: '9007199254740993' },
      },
    };

    const updatedList = KubeList.applyUpdate(list, updateEvent, itemClass, cluster);

    expect(updatedList.items).toEqual(list.items);
    expect(updatedList.metadata.resourceVersion).toBe('9007199254740993');
  });

  it('should log an error on ERROR event without clearing list resourceVersion', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'ERROR',
      object: {
        apiVersion: 'v1',
        kind: 'Status',
        metadata: {},
      } as any,
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(consoleErrorSpy).toHaveBeenCalledWith('Error in update', updateEvent);
    expect(updatedList).toBe(initialList);
    expect(updatedList.metadata.resourceVersion).toBe('1');
    consoleErrorSpy.mockRestore();
  });

  it('should update resourceVersion on BOOKMARK event without copying items', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'BOOKMARK',
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { resourceVersion: '5' },
      },
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(updatedList.metadata.resourceVersion).toBe('5');
    expect(updatedList.items).toBe(initialList.items);
    consoleErrorSpy.mockRestore();
  });

  it('should log an error on unknown event type without clearing resourceVersion', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const updateEvent: KubeListUpdateEvent<MockKubeObject> = {
      type: 'UNKNOWN' as any,
      object: {
        apiVersion: 'v1',
        kind: 'MockKubeObject',
        metadata: { uid: '1', resourceVersion: '2' },
      },
    };

    const updatedList = KubeList.applyUpdate(initialList, updateEvent, itemClass, cluster);

    expect(consoleErrorSpy).toHaveBeenCalledWith('Unknown update type', updateEvent);
    expect(updatedList).toBe(initialList);
    consoleErrorSpy.mockRestore();
  });

  it('preserves precision for large opaque resource versions above Number.MAX_SAFE_INTEGER', () => {
    const largeInitialList: KubeList<any> = {
      kind: 'MockKubeList',
      apiVersion: 'v1',
      items: [
        {
          apiVersion: 'v1',
          kind: 'MockKubeObject',
          metadata: { uid: '1', resourceVersion: '18014398509481984' },
        },
      ],
      metadata: {
        resourceVersion: '18014398509481984',
      },
    };

    const modified = KubeList.applyUpdate(
      largeInitialList,
      {
        type: 'MODIFIED',
        object: {
          apiVersion: 'v1',
          kind: 'MockKubeObject',
          metadata: { uid: '1', resourceVersion: '18014398509481985' } as any,
        },
      },
      itemClass,
      cluster
    );

    expect(modified).not.toBe(largeInitialList);
    expect(modified.metadata.resourceVersion).toBe('18014398509481985');
    expect(modified.items[0].metadata.resourceVersion).toBe('18014398509481985');

    const bookmarked = KubeList.applyUpdate(
      modified,
      {
        type: 'BOOKMARK',
        object: {
          apiVersion: 'v1',
          kind: 'MockKubeObject',
          metadata: { resourceVersion: '18014398509481986' } as any,
        },
      },
      itemClass,
      cluster
    );

    expect(bookmarked.metadata.resourceVersion).toBe('18014398509481986');
  });

  it('rejects stale decimal resource versions during replay while allowing newer opaque tokens', () => {
    const listAt10: KubeList<any> = {
      ...initialList,
      metadata: { resourceVersion: '10' },
    };

    const staleDecimal = KubeList.applyUpdate(
      listAt10,
      {
        type: 'MODIFIED',
        object: {
          apiVersion: 'v1',
          kind: 'MockKubeObject',
          metadata: { uid: '1', resourceVersion: '9' } as any,
        },
      },
      itemClass,
      cluster
    );
    expect(staleDecimal).toBe(listAt10);

    const largeList: KubeList<any> = {
      ...initialList,
      metadata: { resourceVersion: '18014398509481984' },
    };
    const staleLargeDecimal = KubeList.applyUpdate(
      largeList,
      {
        type: 'BOOKMARK',
        object: {
          apiVersion: 'v1',
          kind: 'MockKubeObject',
          metadata: { resourceVersion: '18014398509481983' } as any,
        },
      },
      itemClass,
      cluster
    );
    expect(staleLargeDecimal).toBe(largeList);

    const opaqueList: KubeList<any> = {
      ...initialList,
      metadata: { resourceVersion: 'rv-b' },
    };
    const differentOpaque = KubeList.applyUpdate(
      opaqueList,
      {
        type: 'BOOKMARK',
        object: {
          apiVersion: 'v1',
          kind: 'MockKubeObject',
          metadata: { resourceVersion: 'rv-a' } as any,
        },
      },
      itemClass,
      cluster
    );
    expect(differentOpaque.metadata.resourceVersion).toBe('rv-a');
  });
});
