/*
 * Copyright 2026 The Kubernetes Authors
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
import { getCustomClusterNames } from './customClusterNames';

type Clusters = Parameters<typeof getCustomClusterNames>[0];

function clusters(...entries: Array<[string, string?]>): Clusters {
  return Object.fromEntries(
    entries.map(([name, customName]) => [
      name,
      {
        name,
        meta_data: customName ? { extensions: { headlamp_info: { customName } } } : undefined,
      },
    ])
  ) as unknown as Clusters;
}

describe('getCustomClusterNames', () => {
  it('returns an empty list while clusters are loading', () => {
    expect(getCustomClusterNames(null)).toEqual([]);
    expect(getCustomClusterNames(undefined as unknown as Clusters)).toEqual([]);
  });

  it('sorts by cluster name when there is no custom name', () => {
    const sorted = getCustomClusterNames(clusters(['prod'], ['dev'], ['staging']));
    expect(sorted.map(cluster => cluster.name)).toEqual(['dev', 'prod', 'staging']);
  });

  it('sorts by custom display name instead of connection name', () => {
    const sorted = getCustomClusterNames(
      clusters(['zzz-connection', 'Alpha'], ['aaa-connection', 'Zulu'])
    );
    expect(sorted.map(cluster => cluster.name)).toEqual(['zzz-connection', 'aaa-connection']);
  });

  it('breaks display-name ties by connection name', () => {
    const sorted = getCustomClusterNames(
      clusters(['b-connection', 'Same'], ['a-connection', 'Same'])
    );
    expect(sorted.map(cluster => cluster.name)).toEqual(['a-connection', 'b-connection']);
  });
});
