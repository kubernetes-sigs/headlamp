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

import { createTheme, ThemeProvider } from '@mui/material/styles';
import { configureStore } from '@reduxjs/toolkit';
import { act, render, screen } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import { useEffect, useState } from 'react';
import { Provider } from 'react-redux';
import { Router } from 'react-router-dom';
import filterReducer, { initialState as FILTER_INITIAL_STATE } from '../../redux/filterSlice';
import { GraphNode, GraphSource } from './graph/graphModel';
import { GraphView } from './GraphView';

const mocks = vi.hoisted(() => ({
  shownSourceIds: [] as string[],
  applyGraphLayout: vi.fn().mockResolvedValue({ nodes: [], edges: [] }),
  emptyList: [[], null],
}));

vi.mock('../../lib/k8s/namespace', () => ({ default: { useList: () => mocks.emptyList } }));
vi.mock('../../lib/k8s/node', () => ({ default: { useList: () => mocks.emptyList } }));
vi.mock('../../settings/useAdminSettings', () => ({
  selectEffectiveSettings: () => ({ expandLargeGraph: false }),
}));
vi.mock('./graph/graphLayout', () => ({ applyGraphLayout: mocks.applyGraphLayout }));
vi.mock('./GraphRenderer', () => ({
  GraphRenderer: ({ nodes, isLoading }: { nodes: GraphNode[]; isLoading: boolean }) => (
    <div data-testid="renderer">{isLoading ? 'loading' : nodes.map(it => it.id).join()}</div>
  ),
}));
vi.mock('../common/NamespacesAutocomplete', () => ({ NamespacesAutocomplete: () => null }));
vi.mock('./sources/GraphSourcesView', () => ({
  GraphSourcesView: ({ sources }: { sources: GraphSource[] }) => {
    mocks.shownSourceIds = sources.map(it => it.id);
    return null;
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const callerSource: GraphSource = { id: 'caller', label: 'Caller', useData: () => null };
const pluginSource: GraphSource = { id: 'plugin', label: 'Plugin', useData: () => null };

function renderGraphView(
  includePluginSources: boolean | undefined,
  defaultSources = [callerSource]
) {
  const store = configureStore({
    reducer: {
      filter: filterReducer,
      graphView: (state = { graphSources: [pluginSource] }) => state,
    } as any,
    preloadedState: { filter: { ...FILTER_INITIAL_STATE } } as any,
    middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
  });
  const history = createMemoryHistory({ initialEntries: ['/map'] });
  return render(
    <Provider store={store}>
      <ThemeProvider theme={createTheme()}>
        <Router history={history}>
          <GraphView
            defaultSources={defaultSources}
            defaultRelations={[]}
            includePluginSources={includePluginSources}
          />
        </Router>
      </ThemeProvider>
    </Provider>
  );
}

describe('GraphView sources', () => {
  beforeEach(() => {
    mocks.shownSourceIds = [];
  });

  it('adds the sources registered by plugins to defaultSources by default', async () => {
    const { findByTestId } = renderGraphView(undefined);
    await findByTestId('renderer');

    expect(mocks.shownSourceIds).toEqual(['caller', 'plugin']);
  });

  it('shows only defaultSources when includePluginSources is false', async () => {
    const { findByTestId } = renderGraphView(false);
    await findByTestId('renderer');

    expect(mocks.shownSourceIds).toEqual(['caller']);
  });
});

describe('GraphView loader', () => {
  let setSlowData: (data: { nodes: GraphNode[] } | null) => void;
  let finishLayout: () => void;

  const fastData = { nodes: [{ id: 'fast' }] };
  const sources: GraphSource[] = [
    { id: 'fast', label: 'Fast', useData: () => fastData },
    {
      id: 'slow',
      label: 'Slow',
      useData: function useSlowData() {
        const [data, setData] = useState<{ nodes: GraphNode[] } | null>(null);
        useEffect(() => {
          setSlowData = setData;
        }, []);
        return data;
      },
    },
  ];

  /** Gives the slow source a node, or makes it load again. */
  const setSlowNode = (id: string | null) => {
    act(() => setSlowData(id === null ? null : { nodes: [{ id }] }));
    // Source updates are throttled
    act(() => void vi.advanceTimersByTime(1000));
  };
  const layOut = () => act(async () => finishLayout());
  const shown = () => screen.getByTestId('renderer').textContent;

  beforeEach(() => {
    vi.useFakeTimers();
    finishLayout = () => {};
    mocks.applyGraphLayout.mockImplementation(
      ({ nodes = [] }: GraphNode) =>
        new Promise(resolve => {
          finishLayout = () =>
            resolve({ nodes: nodes.map(it => ({ ...it, position: { x: 0, y: 0 } })), edges: [] });
        })
    );
    renderGraphView(false, sources);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays until the complete graph is laid out', async () => {
    // Enough time to lay out the part that has loaded
    act(() => void vi.advanceTimersByTime(1000));
    await layOut();
    expect(shown()).toBe('loading');

    setSlowNode('slow');
    expect(shown()).toBe('loading');

    await layOut();
    expect(shown()).toBe('fast,slow');
  });

  it('stays during a reload until the new graph is laid out', async () => {
    setSlowNode('old');
    await layOut();
    expect(shown()).toBe('fast,old');

    setSlowNode(null);
    setSlowNode('new');
    expect(shown()).toBe('loading');

    await layOut();
    expect(shown()).toBe('fast,new');
  });

  it('does not hide the graph while a live update is laid out', async () => {
    setSlowNode('pod');
    await layOut();

    setSlowNode('updated');
    expect(shown()).toBe('fast,pod');

    await layOut();
    expect(shown()).toBe('fast,updated');
  });

  it.each([
    { outcome: 'is empty', layout: () => Promise.resolve({ nodes: [], edges: [] }) },
    { outcome: 'fails', layout: () => Promise.reject(new Error('No layout')) },
  ])('goes away when the layout $outcome', async ({ layout }) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.applyGraphLayout.mockImplementation(layout);

    setSlowNode('slow');
    await act(async () => {});

    expect(shown()).toBe('');
    consoleError.mockRestore();
  });
});
