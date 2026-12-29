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
import { render } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import { Provider } from 'react-redux';
import { Router } from 'react-router-dom';
import filterReducer, { initialState as FILTER_INITIAL_STATE } from '../../redux/filterSlice';
import { GraphSource } from './graph/graphModel';
import { GraphView } from './GraphView';

const mocks = rstest.hoisted(() => ({ shownSourceIds: [] as string[] }));

rstest.mock('../../lib/k8s/namespace', () => ({ default: { useList: () => [[], null] } }));
rstest.mock('../../lib/k8s/node', () => ({ default: { useList: () => [[], null] } }));
rstest.mock('../../settings/useAdminSettings', () => ({
  selectEffectiveSettings: () => ({ expandLargeGraph: false }),
}));
rstest.mock('./GraphRenderer', () => ({ GraphRenderer: () => <div data-testid="renderer" /> }));
rstest.mock('../common/NamespacesAutocomplete', () => ({ NamespacesAutocomplete: () => null }));
rstest.mock('./sources/GraphSourcesView', () => ({
  GraphSourcesView: ({ sources }: { sources: GraphSource[] }) => {
    mocks.shownSourceIds = sources.map(it => it.id);
    return null;
  },
}));
rstest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const callerSource: GraphSource = { id: 'caller', label: 'Caller', useData: () => null };
const pluginSource: GraphSource = { id: 'plugin', label: 'Plugin', useData: () => null };

function renderGraphView(includePluginSources: boolean | undefined) {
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
            defaultSources={[callerSource]}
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
