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
import { render, waitFor } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import { Provider } from 'react-redux';
import { Router } from 'react-router-dom';
import filterReducer, { initialState as FILTER_INITIAL_STATE } from '../../redux/filterSlice';
import { GraphView } from './GraphView';

vi.mock('../../lib/k8s/namespace', () => ({ default: { useList: () => [[], null] } }));
vi.mock('../../lib/k8s/node', () => ({ default: { useList: () => [[], null] } }));
vi.mock('../../settings/useAdminSettings', () => ({
  selectEffectiveSettings: () => ({ expandLargeGraph: false }),
}));
vi.mock('./GraphRenderer', () => ({ GraphRenderer: () => <div data-testid="renderer" /> }));
vi.mock('../common/NamespacesAutocomplete', () => ({
  NamespacesAutocomplete: () => <div data-testid="namespaces-autocomplete" />,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function renderGraphView(embedded: boolean | undefined, initialPath: string) {
  const store = configureStore({
    reducer: {
      filter: filterReducer,
      graphView: (state = { graphSources: [] }) => state,
    } as any,
    preloadedState: {
      filter: { ...FILTER_INITIAL_STATE, namespaces: new Set(['kube-system']) },
    } as any,
    middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
  });
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const result = render(
    <Provider store={store}>
      <ThemeProvider theme={createTheme()}>
        <Router history={history}>
          <GraphView
            embedded={embedded}
            defaultSources={[]}
            defaultRelations={[]}
            defaultNodeSelection="node-1"
          />
        </Router>
      </ThemeProvider>
    </Provider>
  );
  return { ...result, store, history };
}

describe('GraphView embedded', () => {
  it('writes selection and grouping to the URL and shows the namespace selector by default', async () => {
    const { history, findByTestId } = renderGraphView(undefined, '/map');

    await waitFor(() => expect(history.location.search).toContain('node=node-1'));
    expect(history.location.search).toContain('group=namespace');
    expect(await findByTestId('namespaces-autocomplete')).toBeTruthy();
  });

  it('leaves the URL and the global namespace filter alone when embedded', async () => {
    const { history, store, findByTestId, queryByTestId } = renderGraphView(
      true,
      '/c/test/crd/foo?tab=graph&namespace=default'
    );

    await findByTestId('renderer');
    // Give effects the chance to run.
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(history.location.search).toBe('?tab=graph&namespace=default');
    expect(history.length).toBe(1);
    expect(store.getState().filter.namespaces).toEqual(new Set(['kube-system']));
    expect(queryByTestId('namespaces-autocomplete')).toBeNull();
  });
});
