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
import { getNamespaceGroupId } from './graphGrouping';
import type { GraphEdge, GraphNode } from './graphModel';
import { getGraphForSelectedNamespace } from './graphSimplification';

type Graph = { nodes: GraphNode[]; edges: GraphEdge[] };
type SimplifiedGraph = Graph & { simplified: boolean };

export function getGraphForNamespaceSelection(
  filteredGraph: Graph,
  simplifiedGraph: SimplifiedGraph,
  namespaces: Namespace[],
  selectedNodeId?: string,
  showClusters = false
) {
  // A namespace the user cannot get is a placeholder without a uid, so its group keeps the
  // synthetic id. An empty selection matches nothing.
  const selectedNamespace = selectedNodeId
    ? namespaces.find(namespace =>
        namespace.metadata.uid
          ? namespace.metadata.uid === selectedNodeId
          : getNamespaceGroupId(
              namespace.metadata.name,
              showClusters ? namespace.cluster : undefined
            ) === selectedNodeId
      )
    : undefined;

  return getGraphForSelectedNamespace(
    filteredGraph,
    simplifiedGraph,
    selectedNamespace?.metadata.name,
    selectedNamespace?.cluster
  );
}
