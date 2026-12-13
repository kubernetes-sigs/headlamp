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

import { render, screen, waitFor } from '@testing-library/react';

vi.mock('./GraphView', async () => {
  await new Promise(resolve => setTimeout(resolve, 50));
  return { GraphView: () => <div>loaded graph</div> };
});

describe('ResourceMapGraphView', () => {
  // The lazy import is cached once it resolves, so load a fresh copy per test.
  beforeEach(() => {
    vi.resetModules();
  });

  test('reserves the requested height while the graph loads', async () => {
    const { GraphView } = await import('./ResourceMapGraphView');
    render(<GraphView height="600px" />);

    expect(screen.getByTestId('graph-view-fallback')).toHaveStyle({ height: '600px' });

    expect(await screen.findByText('loaded graph')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('graph-view-fallback')).toBeNull());
  });

  test('reserves the default graph height when no height is given', async () => {
    const { GraphView } = await import('./ResourceMapGraphView');
    render(<GraphView />);

    expect(screen.getByTestId('graph-view-fallback')).toHaveStyle({ height: '800px' });

    expect(await screen.findByText('loaded graph')).toBeInTheDocument();
  });
});
