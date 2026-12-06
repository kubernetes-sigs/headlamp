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

import React from 'react';

/** Identifies the current allowed-namespace selector resolution state. */
export const AllowedNamespacesResolutionContext = React.createContext('');

export const AllowedNamespacesSelectorContext = React.createContext<{
  registerCluster: (cluster: string) => () => void;
  waiting: boolean;
  discoveryWaiting?: boolean;
  /** The clusters the provider resolves. */
  clusters?: string[];
  /** Clusters whose namespace discovery has no result yet for the current identity. */
  discoveryPendingClusters?: string[];
} | null>(null);
