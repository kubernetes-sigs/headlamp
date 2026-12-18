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

import { ThemeProvider } from '@mui/material/styles';
import { alpha } from '@mui/system/colorManipulator';
import { render, screen } from '@testing-library/react';
import { Position } from '@xyflow/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../../lib/themes';
import { lightTheme } from '../../App/defaultAppThemes';
import { GraphEdgeComponent } from './GraphEdgeComponent';

const mocks = vi.hoisted(() => ({
  baseEdgeProps: undefined as Record<string, any> | undefined,
}));

vi.mock('@xyflow/react', async importOriginal => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  return {
    ...actual,
    BaseEdge: (props: Record<string, any>) => {
      mocks.baseEdgeProps = props;
      return <path data-testid="base-edge" id={props.id} d={props.path} />;
    },
    EdgeLabelRenderer: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="edge-label-renderer">{children}</div>
    ),
  };
});

const theme = createMuiTheme(lightTheme);

function makeEdgeProps(
  overrides: {
    id?: string;
    parentOffset?: { x: number; y: number };
    startPoint?: { x: number; y: number };
    bendPoints?: [{ x: number; y: number }, { x: number; y: number }];
    endPoint?: { x: number; y: number };
    label?: React.ReactNode;
  } = {}
) {
  const {
    id = 'edge-1',
    parentOffset = { x: 0, y: 0 },
    startPoint = { x: 0, y: 0 },
    bendPoints = [
      { x: 40, y: 0 },
      { x: 40, y: 80 },
    ],
    endPoint = { x: 80, y: 80 },
    label,
  } = overrides;

  return {
    id,
    source: 'node-1',
    target: 'node-2',
    sourceX: startPoint.x,
    sourceY: startPoint.y,
    targetX: endPoint.x,
    targetY: endPoint.y,
    sourcePosition: Position.Right,
    targetPosition: Position.Left,
    data: {
      parentOffset,
      sections: [{ startPoint, bendPoints, endPoint }],
      label,
    },
  };
}

function renderEdge(props = makeEdgeProps()) {
  return render(
    <ThemeProvider theme={theme}>
      <svg>
        <GraphEdgeComponent {...props} />
      </svg>
    </ThemeProvider>
  );
}

describe('GraphEdgeComponent', () => {
  beforeEach(() => {
    mocks.baseEdgeProps = undefined;
  });

  it('builds a cubic bezier SVG path and applies the theme stroke style', () => {
    renderEdge(makeEdgeProps({ id: 'pod-to-service' }));

    expect(mocks.baseEdgeProps).toMatchObject({
      id: 'pod-to-service',
      path: 'M 0,0 C 40,0 40,80 80,80',
      style: {
        stroke: alpha(theme.palette.action.active, 0.8),
      },
    });
    expect(screen.queryByTestId('edge-label-renderer')).not.toBeInTheDocument();
  });

  it('applies parentOffset to both the SVG path and the Bezier midpoint label position', () => {
    renderEdge(
      makeEdgeProps({
        parentOffset: { x: 100, y: 50 },
        startPoint: { x: 0, y: 0 },
        bendPoints: [
          { x: 64, y: 0 },
          { x: 96, y: 16 },
        ],
        endPoint: { x: 80, y: 80 },
        label: 'targets',
      })
    );

    expect(mocks.baseEdgeProps?.path).toBe('M 100,50 C 164,50 196,66 180,130');

    // Asymmetric control points ensure the cubic Bezier t = 0.5 midpoint (170, 66)
    // differs from a naive endpoint midpoint (140, 90).
    const labelElement = screen.getByText('targets');
    expect(labelElement).toHaveClass('nodrag', 'nopan');
    expect(labelElement).toHaveStyle({
      position: 'absolute',
      transform: 'translate(-50%, -50%) translate(170px,66px)',
      background: theme.palette.background.paper,
      color: theme.palette.text.secondary,
      border: `1px solid ${alpha(theme.palette.divider, 0.6)}`,
      pointerEvents: 'none',
    });
  });

  it('omits the label renderer when data.label is empty or undefined', () => {
    const { rerender } = renderEdge(makeEdgeProps({ label: '' }));
    expect(screen.queryByTestId('edge-label-renderer')).not.toBeInTheDocument();

    rerender(
      <ThemeProvider theme={theme}>
        <svg>
          <GraphEdgeComponent {...makeEdgeProps({ label: <span>custom-node</span> })} />
        </svg>
      </ThemeProvider>
    );

    expect(screen.getByTestId('edge-label-renderer')).toBeInTheDocument();
    expect(screen.getByText('custom-node')).toBeInTheDocument();
  });
});
