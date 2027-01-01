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

import { configureStore } from '@reduxjs/toolkit';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { Provider } from 'react-redux';
import { Cluster } from '../lib/k8s/cluster';
import { selectClusterPresentation, useClusterPresentation } from './useClusterPresentation';

function makeCluster(
  name: string,
  server = 'https://localhost:6443',
  customName?: string
): Cluster {
  return {
    name,
    server,
    useToken: false,
    auth_type: 'token',
    ...(customName
      ? {
          meta_data: {
            extensions: {
              headlamp_info: {
                customName,
              },
            },
          },
        }
      : {}),
  };
}

describe('selectClusterPresentation', () => {
  it('merges allClusters, clusters, and statelessClusters with expected precedence', () => {
    const state = {
      config: {
        allClusters: {
          a: makeCluster('a', 'https://all-a', 'Cluster A'),
          b: makeCluster('b', 'https://all-b'),
        },
        clusters: {
          b: makeCluster('b', 'https://server-b'),
          c: makeCluster('c', 'https://server-c'),
        },
        statelessClusters: {
          c: makeCluster('c', 'https://stateless-c'),
        },
      },
    };

    const result = selectClusterPresentation(state, 'en');
    const byName = Object.fromEntries(result.clusters.map(c => [c.name, c]));

    expect(Object.keys(byName).sort()).toEqual(['a', 'b', 'c']);
    expect(byName.a.server).toBe('https://all-a');
    expect(byName.b.server).toBe('https://server-b');
    expect(byName.c.server).toBe('https://stateless-c');
    expect(result.getLabel('a').text).toBe('Cluster A');
    expect(result.getLabel('missing').text).toBe('missing');
  });

  it('memoizes output when unrelated state changes and recomputes when language changes', () => {
    const config = {
      clusters: { prod: makeCluster('prod') },
    };
    const state1 = { config, other: 1 } as any;
    const state2 = { config, other: 2 } as any;

    const first = selectClusterPresentation(state1, 'en');
    const second = selectClusterPresentation(state2, 'en');
    expect(second).toBe(first);

    const third = selectClusterPresentation(state2, 'fr');
    expect(third).not.toBe(first);
    expect(third.getLabel('prod').text).toBe('prod');
  });
});

describe('useClusterPresentation', () => {
  function Harness() {
    const { clusters, getLabel } = useClusterPresentation();
    return (
      <div>
        <span data-testid="count">{clusters.length}</span>
        <span data-testid="label">{getLabel('alpha').text}</span>
      </div>
    );
  }

  it('reads clusters and resolves labels from Redux state', () => {
    const testStore = configureStore({
      reducer: {
        config: () => ({
          clusters: {
            alpha: makeCluster('alpha', 'https://localhost:6443', 'Alpha Display'),
          },
          allClusters: null,
          statelessClusters: null,
          clusterSources: [],
        }),
      },
    });

    render(
      <Provider store={testStore}>
        <Harness />
      </Provider>
    );

    expect(screen.getByTestId('count').textContent).toBe('1');
    expect(screen.getByTestId('label').textContent).toBe('Alpha Display');
  });
});
