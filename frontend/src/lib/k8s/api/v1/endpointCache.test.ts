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

import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearEndpointCache,
  endpointCacheKey,
  getEndpointOrder,
  getPreferredEndpoint,
  isCrdUrl,
  recordEndpointNotFound,
  recordEndpointSuccess,
} from './endpointCache';

describe('endpointCache', () => {
  beforeEach(() => clearEndpointCache());

  it('builds a key from group, version and resource', () => {
    expect(
      endpointCacheKey([
        { group: 'a.io', version: 'v1', resource: 'x' },
        { group: 'a.io', version: 'v1beta1', resource: 'x' },
      ])
    ).toBe('a.io/v1/x|a.io/v1beta1/x');
  });

  it('returns the default order when nothing is cached', () => {
    expect(getEndpointOrder('c', 'k', 3)).toEqual([0, 1, 2]);
  });

  it('skips not-found endpoints and puts the preferred one first', () => {
    recordEndpointNotFound('c', 'k', 0);
    recordEndpointSuccess('c', 'k', 2);
    expect(getEndpointOrder('c', 'k', 3)).toEqual([2, 1]);
    expect(getPreferredEndpoint('c', 'k')).toBe(2);
  });

  it('forgets the preferred endpoint once it is reported missing', () => {
    recordEndpointSuccess('c', 'k', 1);
    recordEndpointNotFound('c', 'k', 1);
    expect(getPreferredEndpoint('c', 'k')).toBeUndefined();
    expect(getEndpointOrder('c', 'k', 2)).toEqual([0]);
  });

  it('resets when every endpoint is known to be missing', () => {
    recordEndpointNotFound('c', 'k', 0);
    recordEndpointNotFound('c', 'k', 1);
    expect(getEndpointOrder('c', 'k', 2)).toEqual([0, 1]);
  });

  it('clears by cluster or entirely', () => {
    recordEndpointNotFound('c1', 'k', 0);
    recordEndpointNotFound('c2', 'k', 0);
    clearEndpointCache('c1');
    expect(getEndpointOrder('c1', 'k', 2)).toEqual([0, 1]);
    expect(getEndpointOrder('c2', 'k', 2)).toEqual([1]);
    clearEndpointCache();
    expect(getEndpointOrder('c2', 'k', 2)).toEqual([0, 1]);
  });

  it('recognizes CRD urls', () => {
    expect(isCrdUrl('/apis/apiextensions.k8s.io/v1/customresourcedefinitions')).toBe(true);
    expect(isCrdUrl('/apis/apiextensions.k8s.io/v1/customresourcedefinitions?watch=1')).toBe(true);
    expect(isCrdUrl('/apis/example.io/v1/widgets')).toBe(false);
  });
});
