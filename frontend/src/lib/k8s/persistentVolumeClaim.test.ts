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
import App from '../../App';
import PersistentVolumeClaim, { KubePersistentVolumeClaim } from './persistentVolumeClaim';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const makeClaim = (
  spec?: KubePersistentVolumeClaim['spec'],
  status?: KubePersistentVolumeClaim['status']
) =>
  new PersistentVolumeClaim({
    kind: 'PersistentVolumeClaim',
    apiVersion: 'v1',
    metadata: {
      name: 'my-pvc',
      namespace: 'default',
      uid: 'abc-1234',
      creationTimestamp: '2023-04-27T20:31:27Z',
      resourceVersion: '1234',
    },
    spec,
    status,
  } as KubePersistentVolumeClaim);

describe('PersistentVolumeClaim', () => {
  it('reads the requested storage from the spec', () => {
    expect(makeClaim({ resources: { requests: { storage: '8Gi' } } }).requestedStorage).toBe('8Gi');
    expect(makeClaim({}).requestedStorage).toBeUndefined();
  });

  it('reads the actual size from the status', () => {
    expect(makeClaim(undefined, { capacity: { storage: '8Gi' } }).capacity).toBe('8Gi');
    expect(makeClaim().capacity).toBeUndefined();
  });

  describe('resizeCondition', () => {
    it('reports a volume that is still growing', () => {
      const claim = makeClaim(undefined, {
        conditions: [{ type: 'Resizing', status: 'True', lastProbeTime: '' }],
      });

      expect(claim.resizeCondition?.type).toBe('Resizing');
    });

    it('reports a file system waiting for the node to remount it', () => {
      const claim = makeClaim(undefined, {
        conditions: [{ type: 'FileSystemResizePending', status: 'True', lastProbeTime: '' }],
      });

      expect(claim.resizeCondition?.type).toBe('FileSystemResizePending');
    });

    it.each(['ControllerResizeError', 'NodeResizeError'])(
      'reports %s with its message, ahead of a resize that is still set',
      type => {
        const claim = makeClaim(undefined, {
          conditions: [
            { type: 'Resizing', status: 'True', lastProbeTime: '' },
            { type, status: 'True', lastProbeTime: '', message: 'out of space' },
          ],
        });

        expect(claim.resizeCondition).toMatchObject({ type, message: 'out of space' });
      }
    );

    it('ignores conditions that are not about resizing, and ones that are not set', () => {
      const claim = makeClaim(undefined, {
        conditions: [
          { type: 'Resizing', status: 'False', lastProbeTime: '' },
          { type: 'Pending', status: 'True', lastProbeTime: '' },
        ],
      });

      expect(claim.resizeCondition).toBeUndefined();
      expect(makeClaim().resizeCondition).toBeUndefined();
    });
  });

  describe('expansionStatus', () => {
    it('gives the message of the resize condition', () => {
      const claim = makeClaim(undefined, {
        conditions: [
          { type: 'ControllerResizeError', status: 'True', lastProbeTime: '', message: 'full' },
        ],
        allocatedResourceStatuses: { storage: 'ControllerResizeInfeasible' },
      });

      expect(claim.expansionStatus).toBe('full');
    });

    it('gives the type of a resize condition without a message', () => {
      const claim = makeClaim(undefined, {
        conditions: [{ type: 'Resizing', status: 'True', lastProbeTime: '', message: '' }],
      });

      expect(claim.expansionStatus).toBe('Resizing');
    });

    it('gives the resize state of the storage when no condition is set', () => {
      const claim = makeClaim(undefined, {
        allocatedResourceStatuses: { storage: 'NodeResizePending' },
      });

      expect(claim.expansionStatus).toBe('NodeResizePending');
    });

    it('is undefined when the claim is not being resized', () => {
      expect(makeClaim().expansionStatus).toBeUndefined();
      expect(makeClaim(undefined, { allocatedResourceStatuses: {} }).expansionStatus).toBe(
        undefined
      );
    });
  });

  it('expands by patching the requested storage', () => {
    const claim = makeClaim({ resources: { requests: { storage: '8Gi' } } });
    const patch = vi.spyOn(claim, 'patch').mockResolvedValue({});

    claim.expandTo('16Gi');

    expect(patch).toHaveBeenCalledWith({
      spec: { resources: { requests: { storage: '16Gi' } } },
    });
  });
});
