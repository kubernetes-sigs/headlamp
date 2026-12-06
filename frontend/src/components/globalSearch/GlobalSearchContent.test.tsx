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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FixedSizeList } from 'react-window';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import { getDefaultRoutes } from '../../lib/router/getDefaultRoutes';
import { setConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { setTheme } from '../App/themeSlice';
import {
  findRenderedOptionIndex,
  flattenAutocompleteOptions,
  GlobalSearchContent,
} from './GlobalSearchContent';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const PREFERRED_DARK_THEME_KEY = 'headlampPreferredDarkTheme';
const REMEMBER_THEME_CHOICES_KEY = 'headlampRememberThemeChoices';

function renderSearch(withCluster = false) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TestContext routerMap={withCluster ? { cluster: 'test' } : undefined} urlPrefix="/c">
        <GlobalSearchContent defaultValue="" maxWidth={500} onBlur={() => {}} />
      </TestContext>
    </QueryClientProvider>
  );
}

async function pickThemeFromSearch(name: string) {
  await userEvent.type(screen.getByRole('combobox'), name);
  await userEvent.click(await screen.findByRole('option', { name: `Theme ${name}` }));
}

describe('GlobalSearchContent theme actions', () => {
  beforeEach(() => {
    localStorage.clear();
    store.dispatch(setTheme('Light'));
  });

  afterEach(() => {
    localStorage.clear();
    store.dispatch(
      setConfig({ clusters: store.getState().config.clusters, forceTheme: undefined })
    );
  });

  it('remembers a theme picked from search as the quick swap preference', async () => {
    renderSearch();

    await pickThemeFromSearch('Lights Out');

    expect(store.getState().theme.name).toBe('Lights Out');
    expect(localStorage.getItem(PREFERRED_DARK_THEME_KEY)).toBe('Lights Out');
  });

  it('does not store a preference when remember mode is off', async () => {
    localStorage.setItem(REMEMBER_THEME_CHOICES_KEY, 'false');
    renderSearch();

    await pickThemeFromSearch('Lights Out');

    expect(store.getState().theme.name).toBe('Lights Out');
    expect(localStorage.getItem(PREFERRED_DARK_THEME_KEY)).toBeNull();
  });

  it('does not offer to switch themes while a theme is forced', async () => {
    store.dispatch(setConfig({ clusters: store.getState().config.clusters, forceTheme: 'Dark' }));
    renderSearch();

    await userEvent.type(screen.getByRole('combobox'), 'Lights Out');

    await expect(
      screen.findByRole('option', { name: 'Theme Lights Out' }, { timeout: 500 })
    ).rejects.toThrow();
    expect(localStorage.getItem(PREFERRED_DARK_THEME_KEY)).toBeNull();
  });
});

describe('GlobalSearchContent virtualized navigation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  describe('GlobalSearchContent terminal routes', () => {
    afterEach(() => {
      store.dispatch(
        setConfig({
          clusters: null,
          clusterTerminalEnabled: false,
        })
      );
    });

    it('does not advertise terminal navigation without backend capability', async () => {
      store.dispatch(
        setConfig({
          clusters: {
            test: {
              name: 'test',
              auth_type: 'oidc',
              terminal_enabled: false,
            },
          },
          clusterTerminalEnabled: true,
        })
      );
      renderSearch(true);

      await userEvent.type(screen.getByRole('combobox'), 'Terminal');

      expect(screen.queryByRole('option', { name: 'Page Terminal' })).not.toBeInTheDocument();
    });

    it('advertises terminal navigation for a capable cluster', async () => {
      store.dispatch(
        setConfig({
          clusters: {
            test: {
              name: 'test',
              auth_type: 'oidc',
              terminal_enabled: true,
            },
          },
          clusterTerminalEnabled: true,
        })
      );
      renderSearch(true);

      await userEvent.type(screen.getByRole('combobox'), 'Terminal');

      expect(await screen.findByRole('option', { name: 'Page Terminal' })).toBeInTheDocument();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('scrolls the virtualized recent list as arrow keys move its highlight', async () => {
    const recentIds = Object.values(getDefaultRoutes())
      .filter(route => route.name && !route.path.includes(':') && !route.disabled)
      .map(route => route.path)
      .slice(0, 12);
    expect(recentIds).toHaveLength(12);
    localStorage.setItem(
      'search-recent-items',
      JSON.stringify(Object.fromEntries(recentIds.map((id, index) => [id, index + 1])))
    );
    const scrollToItem = vi.spyOn(FixedSizeList.prototype, 'scrollToItem');

    renderSearch(true);
    const input = screen.getByRole('combobox');
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(10));
    scrollToItem.mockClear();

    for (let i = 0; i < 11; i++) {
      await userEvent.type(input, '{arrowdown}');
    }

    expect(scrollToItem).toHaveBeenLastCalledWith(11);
  });

  it('scrolls an auto-highlighted first result after the query replaces recent items', async () => {
    const recentIds = Object.values(getDefaultRoutes())
      .filter(route => route.name && !route.path.includes(':') && !route.disabled)
      .map(route => route.path)
      .slice(0, 12);
    localStorage.setItem(
      'search-recent-items',
      JSON.stringify(Object.fromEntries(recentIds.map((id, index) => [id, index + 1])))
    );
    const scrollToItem = vi.spyOn(FixedSizeList.prototype, 'scrollToItem');

    renderSearch(true);
    const input = screen.getByRole('combobox');
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(10));
    await userEvent.type(input, '{arrowdown}');
    scrollToItem.mockClear();

    await userEvent.type(input, 'Light');

    expect(scrollToItem).toHaveBeenCalledWith(0);
  });

  it('looks up highlights in the flattened rendered order rather than the source options', () => {
    const sourceOptions = [{ id: 'first' }, { id: 'filtered-out' }, { id: 'grouped-first' }];
    const renderedOptions = flattenAutocompleteOptions([
      { group: 'recent', options: [{ ...sourceOptions[2] }] },
      { group: 'other', options: [{ ...sourceOptions[0] }] },
    ]);

    expect(findRenderedOptionIndex(sourceOptions, sourceOptions[2])).toBe(2);
    expect(findRenderedOptionIndex(renderedOptions, sourceOptions[2])).toBe(0);
  });

  it('prefers object identity when rendered options share an ID', () => {
    const renderedOptions = [{ id: 'shared-route' }, { id: 'other-route' }, { id: 'shared-route' }];

    expect(findRenderedOptionIndex(renderedOptions, renderedOptions[2])).toBe(2);
    expect(findRenderedOptionIndex(renderedOptions, { ...renderedOptions[2] })).toBe(0);
  });
});
