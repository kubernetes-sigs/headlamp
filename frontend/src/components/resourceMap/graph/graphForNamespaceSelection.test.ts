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

import type Namespace from '../../../lib/k8s/namespace';
import { getGraphForNamespaceSelection } from './graphForNamespaceSelection';
import { getGraphForSelectedNamespace } from './graphSimplification';

vi.mock('./graphSimplification', () => ({
  getGraphForSelectedNamespace: vi.fn((_filtered, simplified) => simplified),
}));

describe('getGraphForNamespaceSelection', () => {
  const namespace = {
    cluster: 'cluster-a',
    metadata: { name: 'selected', uid: 'selected-namespace-uid' },
  } as Namespace;

  const filteredGraph = { nodes: [], edges: [] };
  const simplifiedGraph = { nodes: [], edges: [], simplified: true };

  beforeEach(() => vi.clearAllMocks());

  it('passes the namespace name and cluster for a selected Namespace UID', () => {
    getGraphForNamespaceSelection(
      filteredGraph,
      simplifiedGraph,
      [namespace],
      namespace.metadata.uid
    );

    expect(getGraphForSelectedNamespace).toHaveBeenCalledWith(
      filteredGraph,
      simplifiedGraph,
      namespace.metadata.name,
      'cluster-a'
    );
  });

  it('does not scope a non-namespace selection', () => {
    getGraphForNamespaceSelection(filteredGraph, simplifiedGraph, [namespace], 'pod-uid');

    expect(getGraphForSelectedNamespace).toHaveBeenCalledWith(
      filteredGraph,
      simplifiedGraph,
      undefined,
      undefined
    );
  });

  it('does not scope to a namespace placeholder without a uid when nothing is selected', () => {
    const placeholder = {
      cluster: 'cluster-a',
      metadata: { name: 'forbidden' },
    } as Namespace;

    getGraphForNamespaceSelection(filteredGraph, simplifiedGraph, [placeholder], undefined);

    expect(getGraphForSelectedNamespace).toHaveBeenCalledWith(
      filteredGraph,
      simplifiedGraph,
      undefined,
      undefined
    );
  });

  it('drills into a selected namespace placeholder by its group id in one cluster', () => {
    const placeholder = {
      cluster: 'cluster-a',
      metadata: { name: 'forbidden' },
    } as Namespace;

    getGraphForNamespaceSelection(
      filteredGraph,
      simplifiedGraph,
      [namespace, placeholder],
      'Namespace-forbidden'
    );

    expect(getGraphForSelectedNamespace).toHaveBeenCalledWith(
      filteredGraph,
      simplifiedGraph,
      'forbidden',
      'cluster-a'
    );
  });

  it('drills into a selected namespace placeholder by its group id in several clusters', () => {
    const placeholder = {
      cluster: 'cluster-a',
      metadata: { name: 'forbidden' },
    } as Namespace;

    getGraphForNamespaceSelection(
      filteredGraph,
      simplifiedGraph,
      [namespace, placeholder],
      'Namespace-forbidden/cluster-a',
      true
    );

    expect(getGraphForSelectedNamespace).toHaveBeenCalledWith(
      filteredGraph,
      simplifiedGraph,
      'forbidden',
      'cluster-a'
    );
  });

  it('matches a namespace with a uid only by that uid', () => {
    getGraphForNamespaceSelection(
      filteredGraph,
      simplifiedGraph,
      [namespace],
      'Namespace-selected/cluster-a',
      true
    );

    expect(getGraphForSelectedNamespace).toHaveBeenCalledWith(
      filteredGraph,
      simplifiedGraph,
      undefined,
      undefined
    );
  });
});
