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

import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { BrowserRouter } from 'react-router-dom';
import App from '../../../App';
import { isElectron } from '../../../helpers/isElectron';
import { Cluster } from '../../../lib/k8s/cluster';
import { getClusterAuthQueryState } from '../../../lib/k8s/clusterAuthType';
import { setAppSettings, setConfig } from '../../../redux/configSlice';
import reducers from '../../../redux/reducers/reducers';
import store from '../../../redux/stores/store';
import type { DisplayMode } from '../../../settings/adminSettingsSlice';
import { setAdminSettings } from '../../../settings/adminSettingsSlice';
import Welcome, {
  WELCOME_CLUSTER_VISITED_STORAGE_KEY,
  WELCOME_DISMISSED_STORAGE_KEY,
} from './Welcome';

rstest.mock('../../../helpers/isElectron', () => ({ isElectron: testRunner.fn(() => false) }));

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

let queryClient: QueryClient;

function renderWelcome(welcomeStore: typeof store = store) {
  return render(
    <QueryClientProvider client={queryClient}>
      <Provider store={welcomeStore}>
        <BrowserRouter>
          <Welcome />
        </BrowserRouter>
      </Provider>
    </QueryClientProvider>
  );
}

/** Marks the cluster as signed in, like a successful auth check in RouteSwitcher's AuthRoute. */
function signIn(cluster: string) {
  const { queryKey } = getClusterAuthQueryState(cluster, store.getState().config);
  queryClient.setQueryData(queryKey, {});
}

describe('Welcome', () => {
  beforeEach(() => {
    testRunner.mocked(isElectron).mockReturnValue(false);
    localStorage.clear();
    queryClient = new QueryClient();
    store.dispatch(setAppSettings({ tutorialTooltips: true }));
    store.dispatch(setConfig({ clusters: null }));
    window.history.pushState({}, '', '/c/my-cluster/cluster');
  });

  it('disables guided tooltips from the welcome dialog', () => {
    renderWelcome();

    const checkbox = screen.getByRole('checkbox', { name: 'Disable guided tooltips' });
    expect(checkbox).not.toBeChecked();

    fireEvent.click(checkbox);

    expect(checkbox).toBeChecked();
    expect(store.getState().config.settings.tutorialTooltips).toBe(false);
    expect(JSON.parse(localStorage.getItem('settings') || '{}').tutorialTooltips).toBe(false);

    fireEvent.click(checkbox);
    expect(store.getState().config.settings.tutorialTooltips).toBe(true);
  });

  function storeWithAdminTooltips(display: DisplayMode) {
    const adminStore = configureStore({ reducer: reducers }) as typeof store;
    adminStore.dispatch(setAppSettings({ tutorialTooltips: true }));
    adminStore.dispatch(
      setAdminSettings({
        defaults: { tutorialTooltips: false },
        display: { tutorialTooltips: display },
        clusterDefinedSettings: {},
        clusterDefined: {},
      })
    );
    return adminStore;
  }

  it('shows the admin value and locks the tooltips checkbox when the admin disables it', () => {
    renderWelcome(storeWithAdminTooltips('disabled'));

    const checkbox = screen.getByRole('checkbox', { name: 'Disable guided tooltips' });
    expect(checkbox).toBeChecked();
    expect(checkbox).toBeDisabled();
  });

  it('hides the tooltips checkbox when the admin hides it', () => {
    renderWelcome(storeWithAdminTooltips('hidden'));

    expect(screen.queryByRole('checkbox', { name: 'Disable guided tooltips' })).toBeNull();
    expect(screen.queryByText('Disable helpful tooltips for navigating Headlamp')).toBeNull();
    expect(screen.getByRole('checkbox', { name: "Don't show again" })).toBeInTheDocument();
  });

  it('describes the guided tooltips checkbox without requiring hover', () => {
    renderWelcome();

    const checkbox = screen.getByRole('checkbox', { name: 'Disable guided tooltips' });

    expect(checkbox).toHaveAccessibleDescription(
      'Disable helpful tooltips for navigating Headlamp'
    );
    expect(screen.getByText('Disable helpful tooltips for navigating Headlamp')).toBeVisible();
  });

  it('opens with focus on its heading and a unique accessible name', () => {
    renderWelcome();

    const dialog = screen.getByRole('dialog', { name: 'Welcome to Headlamp' });
    const heading = within(dialog).getByRole('heading', {
      level: 1,
      name: 'Welcome to Headlamp',
    });

    expect(heading).toHaveFocus();
    expect(dialog).toHaveAttribute('aria-labelledby', heading.id);
    expect(document.querySelectorAll(`[id="${heading.id}"]`)).toHaveLength(1);
    expect(heading.parentElement?.closest('h2')).toBeNull();
  });

  it('closes with Escape without persisting dismissal', async () => {
    renderWelcome();

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Welcome to Headlamp' }), {
      key: 'Escape',
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBeNull();
  });

  it('still opens and reports the error when reading dismissal fails', () => {
    const error = new DOMException('Storage is unavailable', 'SecurityError');
    const originalGetItem = localStorage.getItem;
    const getItem = testRunner.spyOn(localStorage, 'getItem').mockImplementation(key => {
      if (key === WELCOME_DISMISSED_STORAGE_KEY) {
        throw error;
      }
      return originalGetItem(key);
    });
    const warn = testRunner.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      renderWelcome();

      expect(screen.getByRole('dialog', { name: 'Welcome to Headlamp' })).toBeVisible();
      expect(warn).toHaveBeenCalledWith('Failed to read welcome dismissal:', error);
    } finally {
      getItem.mockRestore();
      warn.mockRestore();
    }
  });

  it('introduces Headlamp and the current cluster on first use', () => {
    renderWelcome();

    expect(screen.getByText('Welcome to Headlamp')).toBeVisible();
    // Section titles follow the dialog's h1 without skipping heading levels.
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome to Headlamp' })).toBeVisible();
    expect(screen.getByRole('heading', { level: 2, name: 'Quick start' })).toBeVisible();
    expect(screen.queryByRole('heading', { level: 6 })).not.toBeInTheDocument();
    expect(screen.getByText('my-cluster')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Read the docs' })).toHaveAttribute(
      'href',
      'https://headlamp.dev/docs/latest/'
    );
    expect(screen.getByRole('link', { name: 'Explore Learn' })).toHaveAttribute(
      'href',
      'https://headlamp.dev/docs/latest/learn'
    );
    expect(screen.getByRole('button', { name: 'View your clusters' })).toBeVisible();
  });

  it('persists dismissal when "Don\'t show again" is checked before close', () => {
    const { unmount } = renderWelcome();

    fireEvent.click(screen.getByRole('checkbox', { name: "Don't show again" }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBe('true');

    unmount();
    renderWelcome();

    expect(screen.queryByText('Welcome to Headlamp')).not.toBeInTheDocument();
  });

  it('does not persist dismissal when closed without checking "Don\'t show again"', () => {
    const { unmount } = renderWelcome();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBeNull();

    unmount();
    renderWelcome();

    expect(screen.getByText('Welcome to Headlamp')).toBeVisible();
  });

  it('does not show for users who already use Headlamp', () => {
    // A signal of prior usage: the user has connected to clusters before.
    localStorage.setItem('recent_clusters', JSON.stringify(['prod']));

    renderWelcome();

    expect(screen.queryByText('Welcome to Headlamp')).not.toBeInTheDocument();
    // The flag is backfilled so we skip the usage scan on later renders.
    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBe('true');
  });

  describe('after reaching a cluster without the cluster choosers', () => {
    beforeEach(() => {
      store.dispatch(setConfig({ clusters: { 'my-cluster': { name: 'my-cluster' } as Cluster } }));
    });

    it('is not shown again once closed on a signed-in cluster', () => {
      // The single-cluster redirect and bookmarks land here without recording a recent cluster.
      signIn('my-cluster');
      const { unmount } = renderWelcome();

      fireEvent.click(screen.getByRole('button', { name: 'Close' }));

      expect(localStorage.getItem(WELCOME_CLUSTER_VISITED_STORAGE_KEY)).toBe('true');
      expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem('recent_clusters')).toBeNull();

      unmount();
      renderWelcome();

      expect(screen.queryByText('Welcome to Headlamp')).not.toBeInTheDocument();
    });

    it('stays open across a remount until it is closed', () => {
      signIn('my-cluster');
      const { unmount } = renderWelcome();

      expect(localStorage.getItem(WELCOME_CLUSTER_VISITED_STORAGE_KEY)).toBeNull();

      unmount();
      renderWelcome();

      expect(screen.getByText('Welcome to Headlamp')).toBeVisible();
    });

    it('records the visit once sign-in succeeds after the dialog was closed', async () => {
      renderWelcome();

      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(localStorage.getItem(WELCOME_CLUSTER_VISITED_STORAGE_KEY)).toBeNull();

      act(() => signIn('my-cluster'));

      await waitFor(() =>
        expect(localStorage.getItem(WELCOME_CLUSTER_VISITED_STORAGE_KEY)).toBe('true')
      );
    });

    it.each([
      ['a page outside any cluster', '/advanced-search', null],
      ['an unknown cluster', '/c/other-cluster/', 'other-cluster'],
      ['a cluster that has not been signed in to', '/c/my-cluster/login', null],
    ])('is shown again when closed on %s', (_label, path, signedInCluster) => {
      window.history.pushState({}, '', path);
      if (signedInCluster) {
        signIn(signedInCluster);
      }
      const { unmount } = renderWelcome();

      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(localStorage.getItem(WELCOME_CLUSTER_VISITED_STORAGE_KEY)).toBeNull();

      unmount();
      renderWelcome();

      expect(screen.getByText('Welcome to Headlamp')).toBeVisible();
    });

    it('reports a failure to record the visit', () => {
      const error = new DOMException('Storage is full', 'QuotaExceededError');
      const setItem = testRunner.spyOn(localStorage, 'setItem').mockImplementation(() => {
        throw error;
      });
      const warn = testRunner.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        signIn('my-cluster');
        renderWelcome();

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        expect(warn).toHaveBeenCalledWith('Failed to persist welcome cluster visit:', error);
      } finally {
        setItem.mockRestore();
        warn.mockRestore();
      }
    });

    it('still opens and reports the error when reading the visit fails', () => {
      const error = new DOMException('Storage is unavailable', 'SecurityError');
      const originalGetItem = localStorage.getItem;
      const getItem = testRunner.spyOn(localStorage, 'getItem').mockImplementation(key => {
        if (key === WELCOME_CLUSTER_VISITED_STORAGE_KEY) {
          throw error;
        }
        return originalGetItem(key);
      });
      const warn = testRunner.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        renderWelcome();

        expect(screen.getByRole('dialog', { name: 'Welcome to Headlamp' })).toBeVisible();
        expect(warn).toHaveBeenCalledWith('Failed to read welcome cluster visit:', error);
      } finally {
        getItem.mockRestore();
        warn.mockRestore();
      }
    });
  });

  it('routes to the Add Cluster page from the quick-start action in the desktop app', async () => {
    testRunner.mocked(isElectron).mockReturnValue(true);
    window.history.pushState({}, '', '/advanced-search');

    renderWelcome();

    fireEvent.click(screen.getByRole('button', { name: 'Add a cluster' }));

    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBe('true');
    expect(window.location.pathname).toBe('/add-cluster');
    await waitFor(() => expect(screen.queryByText('Welcome to Headlamp')).not.toBeInTheDocument());
  });

  it('routes to the cluster list on web when several clusters are configured', () => {
    store.dispatch(
      setConfig({
        clusters: {
          prod: { name: 'prod' } as Cluster,
          staging: { name: 'staging' } as Cluster,
        },
      })
    );
    window.history.pushState({}, '', '/advanced-search');

    renderWelcome();

    expect(screen.getByText(/Pick a cluster to get started\./)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add a cluster' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View your clusters' }));

    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBe('true');
    expect(window.location.pathname).toBe('/');
    // The user picks a cluster on the list, which records it there.
    expect(localStorage.getItem('recent_clusters')).toBeNull();
  });

  it('opens the only configured cluster on web', () => {
    store.dispatch(setConfig({ clusters: { prod: { name: 'prod' } as Cluster } }));
    window.history.pushState({}, '', '/advanced-search');

    renderWelcome();

    fireEvent.click(screen.getByRole('button', { name: 'Open your cluster' }));

    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBe('true');
    expect(window.location.pathname).toMatch(/^\/c\/prod\/?$/);
    // Recorded like the cluster choosers do, so Home auto-connects to it and
    // Notifications include its warnings on later visits.
    expect(JSON.parse(localStorage.getItem('recent_clusters') ?? 'null')).toEqual(['prod']);
  });

  it('offers every way to set up clusters on web when none are configured', () => {
    store.dispatch(setConfig({ clusters: {} }));

    renderWelcome();

    expect(screen.getByText(/Connect a cluster to get started\./)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add a cluster' })).not.toBeInTheDocument();

    const docs = 'https://headlamp.dev/docs/latest';
    const choices: Array<[RegExp, string, string]> = [
      [
        /view the cluster Headlamp is deployed in/,
        'in-cluster deployment',
        `${docs}/installation/in-cluster/#using-helm`,
      ],
      [
        /add other clusters/,
        'mounted kubeconfig file',
        `${docs}/installation/in-cluster/#use-a-non-default-kube-config-file`,
      ],
      [
        /discover clusters automatically/,
        'Cluster Inventory API',
        `${docs}/installation/in-cluster/#cluster-inventory`,
      ],
      [
        /add clusters from a plugin/,
        'dynamic clusters',
        `${docs}/development/plugins/functionality/#dynamic-clusters`,
      ],
      [
        /use your local kubeconfig in a browser/,
        'headless mode',
        `${docs}/installation/desktop/headless`,
      ],
      [/add clusters from within Headlamp/, 'desktop app', `${docs}/installation/desktop/`],
    ];
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(choices.length);
    choices.forEach(([goal, method, href], i) => {
      expect(items[i]).toHaveTextContent(/^If you wish to /);
      expect(items[i]).toHaveTextContent(goal);
      const link = within(items[i]).getByRole('link', { name: method });
      expect(link).toHaveAttribute('href', href);
      expect(link).toHaveAttribute('target', '_blank');
    });

    fireEvent.click(within(items[0]).getByRole('link'));

    // An external guide shouldn't dismiss the welcome.
    expect(localStorage.getItem(WELCOME_DISMISSED_STORAGE_KEY)).toBeNull();
    expect(screen.getByText('Welcome to Headlamp')).toBeVisible();
  });
});
