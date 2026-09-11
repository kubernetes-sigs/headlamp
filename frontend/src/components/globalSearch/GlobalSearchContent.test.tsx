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

import { composeStories, setProjectAnnotations } from '@storybook/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FixedSizeList } from 'react-window';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as previewAnnotations from '../../../.storybook/preview';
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
import * as stories from './GlobalSearchContent.stories';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

vi.mock('@iconify/react', () => ({
  Icon: () => null,
  InlineIcon: () => null,
  addCollection: () => {},
}));

const annotations = setProjectAnnotations([previewAnnotations, { testingLibraryRender: render }]);
beforeAll(annotations.beforeAll!);

const { FoundSomeResults } = composeStories(stories);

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

describe('GlobalSearchContent keyboard focus', () => {
  it('lets keyboard users focus the results list without focus returning to the input', async () => {
    const user = userEvent.setup();
    await FoundSomeResults.run();

    const input = await screen.findByRole('combobox', {
      name: 'Search resources, pages, clusters by name',
    });
    const results = await screen.findByRole('group', {}, { timeout: 10000 });

    input.focus();
    for (let i = 0; i < 5 && document.activeElement !== results; i++) {
      await user.tab();
    }

    await waitFor(() => expect(document.activeElement).toBe(results));
    expect(results.tabIndex).toBe(0);
  });

  it('clears the query when the Clear button is activated with Enter', async () => {
    const user = userEvent.setup();
    await FoundSomeResults.run();

    const input = await screen.findByPlaceholderText<HTMLInputElement>(
      'Search resources, pages, clusters by name'
    );
    const clear = await screen.findByRole('button', { name: 'Clear' });
    await waitFor(() => expect(input.value).not.toBe(''));

    clear.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(input.value).toBe(''));
  });

  it('still closes the popup when Escape is pressed on the Clear button', async () => {
    const user = userEvent.setup();
    await FoundSomeResults.run();

    const input = await screen.findByRole('combobox', {
      name: 'Search resources, pages, clusters by name',
    });
    const clear = await screen.findByRole('button', { name: 'Clear' });
    await waitFor(() => expect(input.getAttribute('aria-expanded')).toBe('true'));

    clear.focus();
    await user.keyboard('{Escape}');

    await waitFor(() => expect(input.getAttribute('aria-expanded')).toBe('false'));
  });
});
