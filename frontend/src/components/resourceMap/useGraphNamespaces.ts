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

import { createContext, useContext } from 'react';
import { useNamespaces } from '../../redux/filterSlice';

/**
 * Whether the graph is embedded. An embedded graph ignores the application wide
 * namespace filter, so the built-in source and relation loaders must not apply it.
 */
export const GraphEmbeddedContext = createContext(false);

/**
 * Namespaces the built-in graph loaders should list from.
 *
 * Follows the global namespace filter, except in an embedded graph where an empty
 * list (all namespaces) is returned.
 */
export function useGraphNamespaces(): string[] {
  const embedded = useContext(GraphEmbeddedContext);
  const namespaces = useNamespaces();
  return embedded ? noNamespaces : namespaces;
}

const noNamespaces: string[] = [];
