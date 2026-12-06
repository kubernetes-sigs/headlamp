/*
 * Copyright 2026 The Kubernetes Authors.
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
import { formatClusterPathParam } from './cluster';
import { decodeClusterRouteParam, encodeClusterRoute } from './clusterRoute';

describe('encodeClusterRoute', () => {
  it.each([
    ['.', '~hl-v1-Lg'],
    ['..', '~hl-v1-Li4'],
    ['%2E', '%252E'],
    ['%2E%2E', '%252E%252E'],
    ['~hl-Lg', '~hl-v1-fmhsLUxn'],
    ['prod%2Fblue', 'prod%252Fblue'],
    ['prod:eu', 'prod:eu'],
  ])('round-trips %s without colliding with another cluster', (cluster, encoded) => {
    expect(encodeClusterRoute(cluster)).toBe(encoded);
    expect(decodeClusterRouteParam(encoded)).toEqual([cluster]);
  });

  it('preserves a legacy raw reserved-prefix cluster name', () => {
    expect(decodeClusterRouteParam('~hl-Lg')).toEqual(['~hl-Lg']);
  });

  it('preserves a leading BOM in an opaque cluster name', () => {
    const cluster = '\uFEFFprod';
    const encoded = formatClusterPathParam([cluster]);

    expect(encoded).toBe('~hl-v1-77u_cHJvZA');
    expect(decodeClusterRouteParam(encoded)).toEqual([cluster]);
  });
});
