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
import type { ApiResource } from './api/v2/ApiResource';
import {
  apiResourceToParams,
  CORE_GROUP_PATH_SEGMENT,
  findApiResource,
  getPollInterval,
  makeGenericResourceClass,
  resolveResourceClass,
  UNWATCHABLE_POLL_INTERVAL_MS,
} from './genericResource';
import { KubeObject } from './KubeObject';
import MutatingWebhookConfiguration from './mutatingWebhookConfiguration';
import { ResourceClasses } from './resourceClasses';
import ValidatingWebhookConfiguration from './validatingWebhookConfiguration';
import VPA from './vpa';

const flowSchema: ApiResource = {
  apiVersion: 'flowcontrol.apiserver.k8s.io/v1',
  groupName: 'flowcontrol.apiserver.k8s.io',
  version: 'v1',
  pluralName: 'flowschemas',
  singularName: 'flowschema',
  kind: 'FlowSchema',
  isNamespaced: false,
};

const coreResource: ApiResource = {
  apiVersion: 'v1',
  version: 'v1',
  pluralName: 'widgets',
  singularName: 'widget',
  kind: 'Widget',
  isNamespaced: true,
};

describe('apiResourceToParams', () => {
  it('uses the group, version and plural name', () => {
    expect(apiResourceToParams(flowSchema)).toEqual({
      group: 'flowcontrol.apiserver.k8s.io',
      version: 'v1',
      resource: 'flowschemas',
    });
  });

  it('replaces the empty core group so the path segment is never empty', () => {
    expect(apiResourceToParams(coreResource).group).toBe(CORE_GROUP_PATH_SEGMENT);
  });
});

describe('findApiResource', () => {
  const resources = [flowSchema, coreResource];

  it('finds a resource from its route params', () => {
    expect(findApiResource(resources, apiResourceToParams(flowSchema))).toBe(flowSchema);
    expect(findApiResource(resources, apiResourceToParams(coreResource))).toBe(coreResource);
  });

  it('returns undefined for unknown params or before discovery finished', () => {
    expect(findApiResource(resources, { group: 'nope', version: 'v1', resource: 'x' })).toBe(
      undefined
    );
    expect(findApiResource(undefined, apiResourceToParams(flowSchema))).toBe(undefined);
  });
});

describe('makeGenericResourceClass', () => {
  it('describes the resource', () => {
    const cls = makeGenericResourceClass(flowSchema);
    expect(cls.kind).toBe('FlowSchema');
    expect(cls.apiName).toBe('flowschemas');
    expect(cls.apiVersion).toBe('flowcontrol.apiserver.k8s.io/v1');
    expect(cls.isNamespaced).toBe(false);
  });

  it('returns the same class for the same resource', () => {
    expect(makeGenericResourceClass({ ...flowSchema })).toBe(makeGenericResourceClass(flowSchema));
  });

  it('links to the namespaced or cluster scoped details route', () => {
    expect(makeGenericResourceClass(flowSchema).detailsRoute).toBe('genericClusterResource');
    expect(makeGenericResourceClass(coreResource).detailsRoute).toBe('genericResource');
    expect(makeGenericResourceClass(flowSchema).listRoute).toBe('genericResourceList');
  });
});

describe('makeGenericResourceClass actions', () => {
  const nodeMetrics: ApiResource = {
    apiVersion: 'metrics.k8s.io/v1beta1',
    groupName: 'metrics.k8s.io',
    version: 'v1beta1',
    pluralName: 'nodes',
    singularName: '',
    kind: 'NodeMetrics',
    isNamespaced: false,
    verbs: ['get', 'list'],
  };

  it('reports mutating verbs the API does not advertise as not allowed', async () => {
    const fetchAuthorization = vi.spyOn(KubeObject, 'fetchAuthorization');
    const cls = makeGenericResourceClass(nodeMetrics);

    for (const verb of ['create', 'update', 'patch', 'delete']) {
      const result = await cls.getAuthorization(verb);
      expect(result?.status.allowed).toBe(false);
    }
    expect(fetchAuthorization).not.toHaveBeenCalled();
    fetchAuthorization.mockRestore();
  });

  it('still checks RBAC for verbs the API advertises', async () => {
    const getAuthorization = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockResolvedValue({ status: { allowed: true } } as any);
    const cls = makeGenericResourceClass({
      ...nodeMetrics,
      pluralName: 'widgets',
      verbs: ['get', 'list', 'create', 'delete'],
    });

    expect((await cls.getAuthorization('create'))?.status.allowed).toBe(true);
    expect((await cls.getAuthorization('delete'))?.status.allowed).toBe(true);
    expect((await cls.getAuthorization('update'))?.status.allowed).toBe(false);
    expect(getAuthorization).toHaveBeenCalledTimes(2);
    getAuthorization.mockRestore();
  });

  it('does not restrict actions when discovery gave no verbs', async () => {
    const getAuthorization = vi
      .spyOn(KubeObject, 'getAuthorization')
      .mockResolvedValue({ status: { allowed: true } } as any);
    const cls = makeGenericResourceClass({
      ...nodeMetrics,
      pluralName: 'gadgets',
      verbs: undefined,
    });

    expect((await cls.getAuthorization('delete'))?.status.allowed).toBe(true);
    getAuthorization.mockRestore();
  });

  it('builds a separate class when the supported verbs differ', () => {
    expect(makeGenericResourceClass({ ...nodeMetrics, verbs: ['get', 'list', 'delete'] })).not.toBe(
      makeGenericResourceClass(nodeMetrics)
    );
  });
});

describe('getPollInterval', () => {
  it('polls only resources that cannot be watched', () => {
    expect(getPollInterval({ ...flowSchema, verbs: ['get', 'list'] })).toBe(
      UNWATCHABLE_POLL_INTERVAL_MS
    );
    expect(getPollInterval({ ...flowSchema, verbs: ['get', 'list', 'watch'] })).toBeUndefined();
    expect(getPollInterval(flowSchema)).toBeUndefined();
  });
});

describe('resolveResourceClass', () => {
  const resource = (overrides: Partial<ApiResource>): ApiResource => ({
    apiVersion: 'v1',
    version: 'v1',
    pluralName: 'nodes',
    singularName: 'node',
    kind: 'Node',
    isNamespaced: false,
    ...overrides,
  });

  it('uses the registered class for a built-in kind', () => {
    expect(resolveResourceClass(resource({}))).toBe(ResourceClasses.Node);
  });

  it('uses the dedicated classes that ResourceClasses does not list', () => {
    const admission = 'admissionregistration.k8s.io/v1';
    expect(
      resolveResourceClass(
        resource({
          apiVersion: admission,
          groupName: 'admissionregistration.k8s.io',
          pluralName: 'mutatingwebhookconfigurations',
          kind: 'MutatingWebhookConfiguration',
        })
      )
    ).toBe(MutatingWebhookConfiguration);
    expect(
      resolveResourceClass(
        resource({
          apiVersion: admission,
          groupName: 'admissionregistration.k8s.io',
          pluralName: 'validatingwebhookconfigurations',
          kind: 'ValidatingWebhookConfiguration',
        })
      )
    ).toBe(ValidatingWebhookConfiguration);
    expect(
      resolveResourceClass(
        resource({
          apiVersion: 'autoscaling.k8s.io/v1',
          groupName: 'autoscaling.k8s.io',
          pluralName: 'verticalpodautoscalers',
          kind: 'VerticalPodAutoscaler',
          isNamespaced: true,
        })
      )
    ).toBe(VPA);
  });

  it('does not reuse a dedicated class for a same named kind in another group', () => {
    const cls = resolveResourceClass(
      resource({
        apiVersion: 'example.com/v1',
        groupName: 'example.com',
        kind: 'VerticalPodAutoscaler',
        pluralName: 'verticalpodautoscalers',
        isNamespaced: true,
      })
    );
    expect(cls).not.toBe(VPA);
  });

  it('builds a generic class for other kinds', () => {
    expect(resolveResourceClass(flowSchema)).toBe(makeGenericResourceClass(flowSchema));
  });

  it('is not fooled by kinds named after inherited object properties', () => {
    const cls = resolveResourceClass(resource({ kind: 'constructor', pluralName: 'constructors' }));
    expect(cls.kind).toBe('constructor');
  });
});
