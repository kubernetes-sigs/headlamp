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
import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Deployment from '../../../../lib/k8s/deployment';
import { KubeObject } from '../../../../lib/k8s/KubeObject';
import { createMuiTheme } from '../../../../lib/themes';
import {
  addDetailsViewHeaderActionsProcessor,
  DefaultHeaderAction,
  setDetailsViewHeaderAction,
} from '../../../../redux/actionButtonsSlice';
import reducers from '../../../../redux/reducers/reducers';
import { TestContext } from '../../../../test';
import { MainInfoHeader, MainInfoHeaderProps } from './MainInfoSectionHeader';

const theme = createMuiTheme({ name: 'light', base: 'light' });
const DEFAULT_ACTIONS = ['Restart', 'Scale', 'Edit', 'Delete'];

function createStore() {
  return configureStore({
    reducer: reducers,
    // Actions hold components and functions, which are not serializable.
    middleware: getDefaultMiddleware =>
      getDefaultMiddleware({ serializableCheck: false, immutableCheck: false }),
  });
}

function createDeployment() {
  const deployment = new Deployment({
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'web',
      namespace: 'default',
      uid: 'web-uid',
      creationTimestamp: '2025-01-01T00:00:00Z',
    },
    spec: {
      replicas: 1,
      selector: { matchLabels: { app: 'web' } },
      template: { metadata: { labels: { app: 'web' } }, spec: { containers: [], nodeName: '' } },
    },
    status: {},
  } as any);
  // The default buttons only show once the cluster says the user may use them.
  vi.spyOn(deployment, 'getAuthorization').mockResolvedValue({ status: { allowed: true } });
  return deployment;
}

describe('MainInfoHeader', () => {
  let store: ReturnType<typeof createStore>;
  let deployment: Deployment;

  beforeEach(() => {
    store = createStore();
    deployment = createDeployment();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderHeader(props: Partial<MainInfoHeaderProps<KubeObject>> = {}) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <TestContext store={store as any}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider theme={theme}>
            <MainInfoHeader resource={deployment} {...props} />
          </ThemeProvider>
        </QueryClientProvider>
      </TestContext>
    );
  }

  /** Names of the buttons on screen, in order, without the copy button next to the title. */
  function actionNames() {
    return screen
      .queryAllByRole('button')
      .map(button => button.getAttribute('aria-label') ?? button.textContent)
      .filter(name => name !== 'Copy to clipboard');
  }

  /**
   * Verbs the buttons asked permission for. Buttons appear one by one, so a missing button
   * may just not be there yet. A verb that was never checked means it was not rendered.
   */
  function checkedVerbs() {
    return vi.mocked(deployment.getAuthorization).mock.calls.map(([verb]) => verb);
  }

  describe('title', () => {
    it('shows the kind and name of the resource, with a button to copy the name', () => {
      renderHeader({ noDefaultActions: true });

      expect(screen.getByRole('heading', { name: 'Deployment: web' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy to clipboard' })).toBeInTheDocument();
    });

    it('prefers the title prop over the kind and name', () => {
      renderHeader({ title: 'My app', noDefaultActions: true });

      expect(screen.getByRole('heading', { name: 'My app' })).toBeInTheDocument();
      expect(screen.queryByText('Deployment: web')).not.toBeInTheDocument();
    });

    it('shows no title or buttons while there is no resource', () => {
      renderHeader({ resource: null });

      expect(screen.queryByRole('heading')).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
  });

  describe('default actions', () => {
    it('shows restart, scale, edit and delete in that order', async () => {
      renderHeader();

      await waitFor(() => expect(actionNames()).toEqual(DEFAULT_ACTIONS));
    });

    it('hides them with noDefaultActions but keeps the given actions', () => {
      renderHeader({ noDefaultActions: true, actions: [<button key="custom">Custom</button>] });

      expect(actionNames()).toEqual(['Custom']);
      // No permission check means the default buttons were never rendered.
      expect(deployment.getAuthorization).not.toHaveBeenCalled();
    });
  });

  describe('actions prop', () => {
    it('shows given actions before the default ones', async () => {
      renderHeader({
        actions: [<button key="first">First</button>, <button key="second">Second</button>],
      });

      await waitFor(() => expect(actionNames()).toEqual(['First', 'Second', ...DEFAULT_ACTIONS]));
    });

    it('calls an actions function with the resource', () => {
      renderHeader({
        noDefaultActions: true,
        actions: resource => [<button key="custom">Act on {resource?.getName()}</button>],
      });

      expect(actionNames()).toEqual(['Act on web']);
    });

    it.each([
      ['null', null],
      ['a function that returns null', () => null],
    ])('shows only the default actions when it is %s', async (_description, actions) => {
      renderHeader({ actions });

      await waitFor(() => expect(actionNames()).toEqual(DEFAULT_ACTIONS));
    });

    it('passes the resource as item to a component action', () => {
      renderHeader({
        noDefaultActions: true,
        actions: [
          {
            id: 'component',
            action: ({ item }: { item: KubeObject }) => <button>Act on {item.getName()}</button>,
          },
        ],
      });

      expect(actionNames()).toEqual(['Act on web']);
    });

    it('does not render a component action while there is no resource', () => {
      const action = vi.fn(() => <button>Component</button>);
      renderHeader({ resource: null, actions: [{ id: 'component', action }] });

      expect(actionNames()).toEqual([]);
      expect(action).not.toHaveBeenCalled();
    });

    it('skips an action that is null', () => {
      renderHeader({
        noDefaultActions: true,
        actions: [
          { id: 'nothing', action: null },
          { id: 'custom', action: <button>Custom</button> },
        ],
      });

      expect(actionNames()).toEqual(['Custom']);
    });

    describe('when an action throws', () => {
      // Stops jsdom from printing the error that the error boundary handles.
      const preventDefault = (event: ErrorEvent) => event.preventDefault();

      function BrokenAction(): React.ReactElement {
        throw new Error('broken action');
      }

      beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        window.addEventListener('error', preventDefault);
      });

      afterEach(() => {
        window.removeEventListener('error', preventDefault);
      });

      it.each([
        ['a component', BrokenAction],
        ['an element', <BrokenAction key="broken" />],
      ])('keeps the other actions if it is %s', (_description, action) => {
        renderHeader({
          noDefaultActions: true,
          actions: [
            { id: 'broken', action },
            { id: 'custom', action: <button>Custom</button> },
          ],
        });

        expect(actionNames()).toEqual(['Custom']);
      });
    });
  });

  describe('plugin actions', () => {
    it('shows registered actions before the ones from props', () => {
      store.dispatch(setDetailsViewHeaderAction({ id: 'plugin', action: <button>Plugin</button> }));
      renderHeader({ noDefaultActions: true, actions: [<button key="custom">Custom</button>] });

      expect(actionNames()).toEqual(['Plugin', 'Custom']);
    });

    it('lets a processor remove a default action', async () => {
      store.dispatch(
        addDetailsViewHeaderActionsProcessor((_resource, actions) =>
          actions.filter(action => action.id !== DefaultHeaderAction.DELETE)
        )
      );
      renderHeader();

      await waitFor(() => expect(actionNames()).toEqual(['Restart', 'Scale', 'Edit']));
      expect(checkedVerbs()).not.toContain('delete');
    });

    it('lets a processor hide a default action by setting it to null', async () => {
      store.dispatch(
        addDetailsViewHeaderActionsProcessor((_resource, actions) =>
          actions.map(action =>
            action.id === DefaultHeaderAction.DELETE ? { ...action, action: null } : action
          )
        )
      );
      renderHeader();

      await waitFor(() => expect(actionNames()).toEqual(['Restart', 'Scale', 'Edit']));
      expect(checkedVerbs()).not.toContain('delete');
    });

    it('runs processors in order, each on the result of the one before', () => {
      store.dispatch(
        addDetailsViewHeaderActionsProcessor({
          id: 'add',
          processor: (resource, actions) => [
            ...actions,
            { id: 'added', action: <button>Added for {resource?.getName()}</button> },
          ],
        })
      );
      store.dispatch(
        addDetailsViewHeaderActionsProcessor({
          id: 'reverse',
          processor: (_resource, actions) => [...actions].reverse(),
        })
      );
      renderHeader({ noDefaultActions: true, actions: [<button key="custom">Custom</button>] });

      expect(actionNames()).toEqual(['Added for web', 'Custom']);
    });
  });
});
