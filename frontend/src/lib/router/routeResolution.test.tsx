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

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRouteUseClusterURL, type Route } from './index';

function makeRoute(overrides: Partial<Route> = {}): Route {
  return {
    path: '/test',
    sidebar: null,
    component: () => null,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getRouteUseClusterURL', () => {
  it('falls back to the deprecated noCluster and warns about it', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // noCluster: true means the route does *not* use a cluster URL.
    expect(getRouteUseClusterURL(makeRoute({ noCluster: true }))).toBe(false);
    expect(getRouteUseClusterURL(makeRoute({ noCluster: false }))).toBe(true);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0][0]).toContain('noCluster is deprecated');
  });

  it('prefers useClusterURL over noCluster without warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The two flags disagree in both cases, so only useClusterURL decides the result.
    expect(getRouteUseClusterURL(makeRoute({ useClusterURL: true, noCluster: true }))).toBe(true);
    expect(getRouteUseClusterURL(makeRoute({ useClusterURL: false, noCluster: false }))).toBe(
      false
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
