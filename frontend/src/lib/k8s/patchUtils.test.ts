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

import { applyPatch, deepClone } from 'fast-json-patch';
import { describe, expect, it } from 'vitest';
import type { KubeObjectInterface } from './KubeObject';
import {
  computePatchOperations,
  computeRawPatchCount,
  normalizeBaselineForPatch,
} from './patchUtils';

const mockHPA: KubeObjectInterface = {
  apiVersion: 'autoscaling/v2',
  kind: 'HorizontalPodAutoscaler',
  metadata: {
    name: 'my-hpa',
    namespace: 'default',
    creationTimestamp: '2024-01-01T00:00:00Z',
    resourceVersion: '1000',
    uid: 'hpa-uid-123',
  },
  spec: {
    scaleTargetRef: {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      name: 'my-deployment',
    },
    minReplicas: 1,
    maxReplicas: 10,
  },
  status: {
    currentReplicas: 3,
  },
};

describe('computePatchOperations', () => {
  it('returns operations for changed fields', () => {
    const modified = {
      ...mockHPA,
      spec: { ...mockHPA.spec, minReplicas: 2, maxReplicas: 20 },
    };

    const ops = computePatchOperations(mockHPA, modified);

    expect(ops).toContainEqual({ op: 'replace', path: '/spec/minReplicas', value: 2 });
    expect(ops).toContainEqual({ op: 'replace', path: '/spec/maxReplicas', value: 20 });
    expect(ops).toHaveLength(2);
  });

  it('filters out resourceVersion changes', () => {
    const modified = {
      ...mockHPA,
      metadata: { ...mockHPA.metadata, resourceVersion: '9999' },
      spec: { ...mockHPA.spec, minReplicas: 5 },
    };

    const ops = computePatchOperations(mockHPA, modified);

    expect(ops.some(op => op.path === '/metadata/resourceVersion')).toBe(false);
    expect(ops).toContainEqual({ op: 'replace', path: '/spec/minReplicas', value: 5 });
    expect(ops).toHaveLength(1);
  });

  it('returns empty array when there are no changes', () => {
    expect(computePatchOperations(mockHPA, { ...mockHPA })).toHaveLength(0);
  });

  it('returns empty array when only resourceVersion differs', () => {
    const modified = {
      ...mockHPA,
      metadata: { ...mockHPA.metadata, resourceVersion: '9999' },
    };
    expect(computePatchOperations(mockHPA, modified)).toHaveLength(0);
  });

  it('handles field deletion', () => {
    const original = {
      ...mockHPA,
      metadata: { ...mockHPA.metadata, annotations: { 'my-annotation': 'value' } },
    };

    const ops = computePatchOperations(original, mockHPA);

    expect(ops).toContainEqual({ op: 'remove', path: '/metadata/annotations' });
  });

  it('handles field addition', () => {
    const modified = {
      ...mockHPA,
      metadata: { ...mockHPA.metadata, labels: { app: 'test' } },
    };

    const ops = computePatchOperations(mockHPA, modified);

    expect(ops).toContainEqual({ op: 'add', path: '/metadata/labels', value: { app: 'test' } });
  });

  it('filters out status changes', () => {
    const modified = {
      ...mockHPA,
      spec: { ...mockHPA.spec, minReplicas: 3 },
      status: { currentReplicas: 99 },
    };

    const ops = computePatchOperations(mockHPA, modified);

    expect(ops.some(op => op.path.startsWith('/status'))).toBe(false);
    expect(ops).toContainEqual({ op: 'replace', path: '/spec/minReplicas', value: 3 });
    expect(ops).toHaveLength(1);
  });

  it('filters out full status replacement', () => {
    const original = { ...mockHPA };
    const modified = {
      ...mockHPA,
      status: { currentReplicas: 99, desiredReplicas: 10 },
      spec: { ...mockHPA.spec, minReplicas: 5 },
    };

    const ops = computePatchOperations(original, modified);

    expect(ops.some(op => op.path === '/status' || op.path.startsWith('/status/'))).toBe(false);
    expect(ops).toContainEqual({ op: 'replace', path: '/spec/minReplicas', value: 5 });
  });

  it('filters out managedFields removal', () => {
    const original = {
      ...mockHPA,
      metadata: {
        ...mockHPA.metadata,
        managedFields: [
          {
            manager: 'kubectl',
            operation: 'Update',
            apiVersion: 'autoscaling/v2',
            fieldsType: 'FieldsV1',
            fieldsV1: {},
            subresource: '',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      },
    };
    const modified = {
      ...mockHPA,
      spec: { ...mockHPA.spec, minReplicas: 3 },
    };

    const ops = computePatchOperations(original, modified);

    expect(
      ops.some(
        op =>
          op.path === '/metadata/managedFields' || op.path.startsWith('/metadata/managedFields/')
      )
    ).toBe(false);
    expect(ops).toContainEqual({ op: 'replace', path: '/spec/minReplicas', value: 3 });
    expect(ops).toHaveLength(1);
  });

  it('filters out managedFields changes', () => {
    const original = {
      ...mockHPA,
      metadata: {
        ...mockHPA.metadata,
        managedFields: [
          {
            manager: 'kubectl',
            operation: 'Update',
            apiVersion: 'autoscaling/v2',
            fieldsType: 'FieldsV1',
            fieldsV1: {},
            subresource: '',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      },
    };
    const modified = {
      ...mockHPA,
      metadata: {
        ...mockHPA.metadata,
        managedFields: [
          {
            manager: 'helm',
            operation: 'Apply',
            apiVersion: 'autoscaling/v2',
            fieldsType: 'FieldsV1',
            fieldsV1: {},
            subresource: '',
            timestamp: '2024-01-02T00:00:00Z',
          },
        ],
      },
    };

    const ops = computePatchOperations(original, modified);

    expect(
      ops.some(
        op =>
          op.path === '/metadata/managedFields' || op.path.startsWith('/metadata/managedFields/')
      )
    ).toBe(false);
    expect(ops).toHaveLength(0);
  });

  it('filters out generation changes', () => {
    const original = {
      ...mockHPA,
      metadata: { ...mockHPA.metadata, generation: 1 },
    };
    const modified = {
      ...mockHPA,
      metadata: { ...mockHPA.metadata, generation: 5 },
      spec: { ...mockHPA.spec, minReplicas: 3 },
    };

    const ops = computePatchOperations(original, modified);

    expect(ops.some(op => op.path === '/metadata/generation')).toBe(false);
    expect(ops).toContainEqual({ op: 'replace', path: '/spec/minReplicas', value: 3 });
    expect(ops).toHaveLength(1);
  });
});

describe('KubeObject.patchUpdate filtering signal', () => {
  // patchUpdate() in KubeObject.ts uses (rawCount > 0 && filteredOps.length === 0)
  // to detect "user changed something but it was all server-managed" and reject.
  // These tests pin that signal so callers don't accidentally reintroduce silent
  // no-op edits to status/managedFields/etc.

  it('signals filtered-only no-op when only server-managed fields change', () => {
    const modified = {
      ...mockHPA,
      status: { currentReplicas: 99 },
      metadata: { ...mockHPA.metadata, resourceVersion: '2000' },
    };

    const filteredOps = computePatchOperations(mockHPA, modified);
    const rawCount = computeRawPatchCount(mockHPA, modified);

    expect(filteredOps.length).toBe(0);
    expect(rawCount).toBeGreaterThan(0);
  });

  it('signals true no-op when nothing changed', () => {
    const filteredOps = computePatchOperations(mockHPA, { ...mockHPA });
    const rawCount = computeRawPatchCount(mockHPA, { ...mockHPA });

    expect(filteredOps.length).toBe(0);
    expect(rawCount).toBe(0);
  });

  it('treats managedFields-only differences as a true no-op', () => {
    // EditorDialog hides managedFields by default, so an "open + save
    // without changes" produces a diff where the only op is the removal
    // of /metadata/managedFields. That must read as a true no-op, not a
    // filtered-only edit attempt, otherwise patchUpdate would surface a
    // bogus error to the user.
    const original = {
      ...mockHPA,
      metadata: {
        ...mockHPA.metadata,
        managedFields: [
          {
            manager: 'kubectl',
            operation: 'Update',
            apiVersion: 'autoscaling/v2',
            fieldsType: 'FieldsV1',
            fieldsV1: {},
            subresource: '',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      },
    };
    const modified = { ...mockHPA };

    const filteredOps = computePatchOperations(original, modified);
    const rawCount = computeRawPatchCount(original, modified);

    expect(filteredOps.length).toBe(0);
    expect(rawCount).toBe(0);
  });
});

describe('normalizeBaselineForPatch', () => {
  it('removes metadata.managedFields', () => {
    const input = {
      ...mockHPA,
      metadata: {
        ...mockHPA.metadata,
        managedFields: [
          {
            manager: 'kubectl',
            operation: 'Update',
            apiVersion: 'autoscaling/v2',
            fieldsType: 'FieldsV1',
            fieldsV1: {},
            subresource: '',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      },
    };

    const normalized = normalizeBaselineForPatch(input);

    expect((normalized.metadata as { managedFields?: unknown }).managedFields).toBeUndefined();
  });

  it('does not mutate the input object', () => {
    const input = {
      ...mockHPA,
      metadata: {
        ...mockHPA.metadata,
        managedFields: [
          {
            manager: 'kubectl',
            operation: 'Update',
            apiVersion: 'autoscaling/v2',
            fieldsType: 'FieldsV1',
            fieldsV1: {},
            subresource: '',
            timestamp: '2024-01-01T00:00:00Z',
          },
        ],
      },
    };

    normalizeBaselineForPatch(input);

    expect((input.metadata as { managedFields?: unknown[] }).managedFields).toBeDefined();
  });

  it('is a no-op when managedFields is already absent', () => {
    const normalized = normalizeBaselineForPatch(mockHPA);
    expect(normalized).toEqual(mockHPA);
  });
});

describe('computePatchOperations with lists', () => {
  const deployment = (containers: any[], extra: Record<string, any> = {}) =>
    ({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'web', namespace: 'default', resourceVersion: '100' },
      spec: { template: { spec: { containers } } },
      ...extra,
    } as KubeObjectInterface);

  // Applies the patch the way the API server would, to the object it has now.
  const applyOnServer = (serverObject: KubeObjectInterface, ops: any[]) =>
    applyPatch(deepClone(serverObject), ops, true).newDocument;

  it('checks a list before changing an item in it by index', () => {
    const original = deployment([
      { name: 'app', image: 'app:1' },
      { name: 'proxy', image: 'proxy:1' },
    ]);
    const modified = deepClone(original);
    modified.spec.template.spec.containers[1].image = 'proxy:2';

    expect(computePatchOperations(original, modified)).toEqual([
      {
        op: 'test',
        path: '/spec/template/spec/containers',
        value: original.spec.template.spec.containers,
      },
      { op: 'replace', path: '/spec/template/spec/containers/1/image', value: 'proxy:2' },
    ]);
  });

  it('does not change the wrong container when one was added on the server', () => {
    const original = deployment([
      { name: 'app', image: 'app:1' },
      { name: 'proxy', image: 'proxy:1' },
    ]);
    const modified = deepClone(original);
    modified.spec.template.spec.containers[1].image = 'proxy:2';
    const ops = computePatchOperations(original, modified);

    const onServer = deployment([
      { name: 'debug', image: 'busybox' },
      { name: 'app', image: 'app:1' },
      { name: 'proxy', image: 'proxy:1' },
    ]);

    expect(() => applyOnServer(onServer, ops)).toThrow(/test operation failed/i);
  });

  it('does not delete the wrong env var when one was added on the server', () => {
    const env = [
      { name: 'X', value: '1' },
      { name: 'DEBUG', value: 'true' },
      { name: 'Y', value: '2' },
    ];
    const original = deployment([{ name: 'app', image: 'app:1', env }]);
    const modified = deepClone(original);
    modified.spec.template.spec.containers[0].env.splice(1, 1);
    const ops = computePatchOperations(original, modified);

    const onServer = deployment([
      { name: 'app', image: 'app:1', env: [{ name: 'DB_PASSWORD', value: 's' }, ...env] },
    ]);

    expect(() => applyOnServer(onServer, ops)).toThrow(/test operation failed/i);
  });

  it('still applies when only the status changed on the server', () => {
    const original = deployment(
      [
        { name: 'app', image: 'app:1' },
        { name: 'proxy', image: 'proxy:1' },
      ],
      { status: { replicas: 1 } }
    );
    const modified = deepClone(original);
    modified.spec.template.spec.containers[1].image = 'proxy:2';
    const ops = computePatchOperations(original, modified);

    const onServer = deepClone(original);
    onServer.metadata.resourceVersion = '105';
    onServer.status = { replicas: 3 };

    const result = applyOnServer(onServer, ops);
    expect(result.spec.template.spec.containers).toEqual([
      { name: 'app', image: 'app:1' },
      { name: 'proxy', image: 'proxy:2' },
    ]);
  });

  it('checks a whole list before removing it, like emptying it item by item', () => {
    const tolerations = [{ key: 'gpu', operator: 'Exists' }];
    const original = deployment([{ name: 'app', image: 'app:1' }]);
    original.spec.tolerations = tolerations;
    const modified = deepClone(original);
    delete modified.spec.tolerations;
    const ops = computePatchOperations(original, modified);

    expect(ops).toEqual([
      { op: 'test', path: '/spec/tolerations', value: tolerations },
      { op: 'remove', path: '/spec/tolerations' },
    ]);

    const onServer = deepClone(original);
    onServer.spec.tolerations.push({ key: 'spot', operator: 'Exists' });
    expect(() => applyOnServer(onServer, ops)).toThrow(/test operation failed/i);
  });

  describe('when the edited copy leaves out a field inside the list', () => {
    // As the server has it, with a field a class's `readOnlyFields` could hide.
    const onServer = deployment([
      { name: 'app', image: 'app:1', status: 'running' },
      { name: 'proxy', image: 'proxy:1', status: 'running' },
    ]);
    // What the editor shows: the same object without that field.
    const original = deployment([
      { name: 'app', image: 'app:1' },
      { name: 'proxy', image: 'proxy:1' },
    ]);
    const modified = deepClone(original);
    modified.spec.template.spec.containers[1].image = 'proxy:2';

    it('applies when the server object has not changed', () => {
      const ops = computePatchOperations(original, modified, onServer);

      expect(applyOnServer(onServer, ops).spec.template.spec.containers).toEqual([
        { name: 'app', image: 'app:1', status: 'running' },
        { name: 'proxy', image: 'proxy:2', status: 'running' },
      ]);
    });

    it('still rejects the patch when a container was added on the server', () => {
      const ops = computePatchOperations(original, modified, onServer);
      const changed = deepClone(onServer);
      changed.spec.template.spec.containers.unshift({ name: 'debug', image: 'busybox' });

      expect(() => applyOnServer(changed, ops)).toThrow(/test operation failed/i);
    });
  });

  it('does not add a check when a whole list is added', () => {
    const original = deployment([{ name: 'app', image: 'app:1' }]);
    const modified = deepClone(original);
    modified.spec.tolerations = [{ key: 'gpu', operator: 'Exists' }];

    expect(computePatchOperations(original, modified)).toEqual([
      { op: 'add', path: '/spec/tolerations', value: [{ key: 'gpu', operator: 'Exists' }] },
    ]);
  });
});
