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

import { lazy, Suspense } from 'react';
import { defaultGraphHeight } from './graphConstants';
import type { GraphViewProps } from './GraphView';

const LazyGraphView = lazy(async () => {
  const module = await import('./GraphView');

  return {
    default: module.GraphView,
  };
});

/**
 * Lazy loaded GraphView.
 *
 * While the graph code loads, an empty box with the height the graph will have
 * is shown, so the content below it does not jump when the graph appears.
 */
export function GraphView(props: GraphViewProps) {
  return (
    <Suspense
      fallback={
        <div
          data-testid="graph-view-fallback"
          style={{ height: props.height ?? defaultGraphHeight }}
        />
      }
    >
      <LazyGraphView {...props} />
    </Suspense>
  );
}
