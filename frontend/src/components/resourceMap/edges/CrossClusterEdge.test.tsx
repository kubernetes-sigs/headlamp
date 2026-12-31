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

import { render } from '@testing-library/react';
import { Position } from '@xyflow/react';
import Pod from '../../../lib/k8s/pod';
import { podList } from '../../pod/storyHelper';
import { makeGraphLookup } from '../graph/graphLookup';
import { FullGraphContext } from '../graphViewContext';
import { GraphEdgeComponent } from './GraphEdgeComponent';

describe('resource map cluster boundaries', () => {
  it.each([
    ['east', 'west', true],
    ['east', 'east', false],
    ['east', undefined, false],
    [undefined, 'west', false],
  ] as const)('renders an edge from %s to %s', (source, target, dashed) => {
    const nodes = [source, target].map((cluster, index) => ({
      id: String(index),
      kubeObject: cluster ? new Pod(podList[0], cluster) : undefined,
    }));
    const startPoint = { x: 0, y: 0 };
    const endPoint = { x: 100, y: 0 };
    const { container } = render(
      <FullGraphContext.Provider value={{ lookup: makeGraphLookup(nodes, []) }}>
        <svg>
          <GraphEdgeComponent
            id="connection"
            source="0"
            target="1"
            sourcePosition={Position.Right}
            targetPosition={Position.Left}
            sourceX={0}
            sourceY={0}
            targetX={100}
            targetY={0}
            data={{
              parentOffset: startPoint,
              sections: [{ startPoint, endPoint, bendPoints: [startPoint, endPoint] }],
            }}
          />
        </svg>
      </FullGraphContext.Provider>
    );

    const path = container.querySelector<SVGPathElement>('.react-flow__edge-path')!;
    expect(Boolean(path.style.strokeDasharray)).toBe(dashed);
  });
});
