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
import type { ApiResource } from './api/v2/ApiResource';
import {
  apiResourceToParams,
  CORE_GROUP_PATH_SEGMENT,
  findApiResource,
  makeGenericResourceClass,
} from './genericResource';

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
