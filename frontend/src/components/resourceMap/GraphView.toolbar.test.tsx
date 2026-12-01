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
vi.mock('./sources/GraphSourcesView', () => ({
  GraphSourcesView: () => <div data-testid="sources-view" />,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function renderGraphView(showToolbar: boolean | undefined) {
  const store = configureStore({
    reducer: {
      filter: filterReducer,
      graphView: (state = { graphSources: [] }) => state,
    } as any,
    preloadedState: { filter: { ...FILTER_INITIAL_STATE } } as any,
    middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
  });
  const history = createMemoryHistory({ initialEntries: ['/map'] });
  return render(
    <Provider store={store}>
      <ThemeProvider theme={createTheme()}>
        <Router history={history}>
          <GraphView defaultSources={[]} defaultRelations={[]} showToolbar={showToolbar} />
        </Router>
      </ThemeProvider>
    </Provider>
  );
}

describe('GraphView toolbar', () => {
  it('shows the toolbar by default', async () => {
    const { findByTestId, getByText } = renderGraphView(undefined);

    expect(await findByTestId('renderer')).toBeTruthy();
    expect(getByText('Group By')).toBeTruthy();
    expect(await findByTestId('namespaces-autocomplete')).toBeTruthy();
    expect(await findByTestId('sources-view')).toBeTruthy();
  });

  it('shows only the graph when showToolbar is false', async () => {
    const { findByTestId, queryByText, queryByTestId } = renderGraphView(false);

    expect(await findByTestId('renderer')).toBeTruthy();
    expect(queryByText('Group By')).toBeNull();
    expect(queryByTestId('namespaces-autocomplete')).toBeNull();
    expect(queryByTestId('sources-view')).toBeNull();
  });
});
