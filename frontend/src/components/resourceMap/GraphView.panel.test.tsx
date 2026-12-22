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
import { act, render } from '@testing-library/react';
import { createMemoryHistory } from 'history';
import { Provider } from 'react-redux';
import { Router } from 'react-router-dom';
import filterReducer, { initialState as FILTER_INITIAL_STATE } from '../../redux/filterSlice';
import { Activity } from '../activity/Activity';
import { activityReducer, activitySlice } from '../activity/activitySlice';
import { GraphView } from './GraphView';

vi.mock('../activity/Activity', () => ({ Activity: { close: vi.fn() } }));
vi.mock('../../lib/k8s/namespace', () => ({ default: { useList: () => [[], null] } }));
vi.mock('../../lib/k8s/node', () => ({ default: { useList: () => [[], null] } }));
vi.mock('../../settings/useAdminSettings', () => ({
  selectEffectiveSettings: () => ({ expandLargeGraph: false }),
}));
vi.mock('./GraphRenderer', () => ({ GraphRenderer: () => <div data-testid="renderer" /> }));
vi.mock('../common/NamespacesAutocomplete', () => ({ NamespacesAutocomplete: () => null }));
vi.mock('./sources/GraphSourcesView', () => ({ GraphSourcesView: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

/** Renders the Map, then opens the node panel the way clicking a node does. */
async function renderWithOpenPanel() {
  const store = configureStore({
    reducer: {
      filter: filterReducer,
      activity: activityReducer,
      graphView: (state = { graphSources: [] }) => state,
    } as any,
    preloadedState: { filter: { ...FILTER_INITIAL_STATE } } as any,
    middleware: getDefaultMiddleware => getDefaultMiddleware({ serializableCheck: false }),
  });
  const history = createMemoryHistory({ initialEntries: ['/map'] });
  const { findByTestId } = render(
    <Provider store={store}>
      <ThemeProvider theme={createTheme()}>
        <Router history={history}>
          <GraphView defaultSources={[]} defaultRelations={[]} />
        </Router>
      </ThemeProvider>
    </Provider>
  );
  await findByTestId('renderer');
  act(() => {
    history.push('/map?node=n1');
    store.dispatch(activitySlice.actions.launchActivity({ id: 'n1' } as any));
  });
  return { store, history };
}

describe('GraphView node panel', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('pops the node entry when the panel closes', async () => {
    const { store, history } = await renderWithOpenPanel();

    act(() => {
      store.dispatch(activitySlice.actions.close('n1'));
    });

    expect(new URLSearchParams(history.location.search).has('node')).toBe(false);
    expect(history.index).toBe(0);
  });

  it('keeps newer Map changes when the panel closes after them', async () => {
    const { store, history } = await renderWithOpenPanel();
    act(() => {
      history.push('/map?node=n1&group=instance');
    });

    act(() => {
      store.dispatch(activitySlice.actions.close('n1'));
    });

    expect(history.location.search).toBe('?group=instance');
    expect(history.index).toBe(2);
  });

  it('clears the selection but keeps the activity when the panel is minimized', async () => {
    const { store, history } = await renderWithOpenPanel();

    act(() => {
      store.dispatch(activitySlice.actions.update({ id: 'n1', minimized: true }));
    });

    expect(new URLSearchParams(history.location.search).has('node')).toBe(false);
    expect(Activity.close).not.toHaveBeenCalled();
    expect(store.getState().activity.activities.n1).toBeDefined();
  });
});
