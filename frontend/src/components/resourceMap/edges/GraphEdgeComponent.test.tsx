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
import { render, screen } from '@testing-library/react';
import { GraphEdgeComponent } from './GraphEdgeComponent';

const mocks = vi.hoisted(() => ({
  baseEdgeProps: undefined as Record<string, any> | undefined,
  labelRendererRendered: false,
}));

vi.mock('@xyflow/react', () => ({
  BaseEdge: (props: Record<string, any>) => {
    mocks.baseEdgeProps = props;
    return <path data-testid="base-edge" d={props.path} style={props.style} />;
  },
  EdgeLabelRenderer: ({ children }: { children: React.ReactNode }) => {
    mocks.labelRendererRendered = true;
    return <div data-testid="edge-label-renderer">{children}</div>;
  },
}));

const theme = {
  palette: {
    action: { active: '#112233' },
    background: { paper: '#ffffff' },
    text: { secondary: '#445566' },
    divider: '#778899',
  },
} as any;

const defaultData = {
  parentOffset: { x: 100, y: 50 },
  sections: [
    {
      startPoint: { x: 10, y: 20 },
      bendPoints: [
        { x: 30, y: 40 },
        { x: 50, y: 60 },
      ],
      endPoint: { x: 70, y: 80 },
    },
  ],
};

function renderEdge(data: Record<string, any>) {
  return render(
    <ThemeProvider theme={theme}>
      <svg>
        <GraphEdgeComponent id="edge-1" data={data} {...({} as any)} />
      </svg>
    </ThemeProvider>
  );
}

describe('GraphEdgeComponent', () => {
  beforeEach(() => {
    mocks.baseEdgeProps = undefined;
    mocks.labelRendererRendered = false;
  });

  it('renders the cubic Bezier path shifted by parentOffset with the theme stroke color', () => {
    renderEdge({ ...defaultData });

    expect(mocks.baseEdgeProps?.id).toBe('edge-1');
    expect(mocks.baseEdgeProps?.path).toBe('M 110,70 C 130,90 150,110 170,130');
    expect(mocks.baseEdgeProps?.style).toEqual({ stroke: 'rgba(17, 34, 51, 0.8)' });
    expect(screen.getByTestId('base-edge')).toHaveAttribute(
      'd',
      'M 110,70 C 130,90 150,110 170,130'
    );
  });

  it('does not shift the path when parentOffset is zero', () => {
    renderEdge({ ...defaultData, parentOffset: { x: 0, y: 0 } });

    expect(mocks.baseEdgeProps?.path).toBe('M 10,20 C 30,40 50,60 70,80');
  });

  it('renders the label at the shifted Bezier midpoint when data.label is non-empty', () => {
    renderEdge({ ...defaultData, label: 'owns' });

    expect(mocks.labelRendererRendered).toBe(true);
    const label = screen.getByText('owns');
    expect(label).toHaveClass('nodrag', 'nopan');
    expect(label.style.transform).toBe('translate(-50%, -50%) translate(140px,100px)');
    expect(label.style.background).toBe('rgb(255, 255, 255)');
    expect(label.style.color).toBe('rgb(68, 85, 102)');
    expect(label.style.border).toBe('1px solid rgba(119, 136, 153, 0.6)');
    expect(label.style.pointerEvents).toBe('none');
  });

  it('does not render the label renderer when data.label is missing', () => {
    renderEdge({ ...defaultData });

    expect(mocks.labelRendererRendered).toBe(false);
    expect(screen.queryByTestId('edge-label-renderer')).not.toBeInTheDocument();
  });

  it('does not render the label renderer when data.label is an empty string', () => {
    renderEdge({ ...defaultData, label: '' });

    expect(mocks.labelRendererRendered).toBe(false);
    expect(screen.queryByTestId('edge-label-renderer')).not.toBeInTheDocument();
  });
});
