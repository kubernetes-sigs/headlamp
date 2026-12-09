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
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n/config';
import frTranslations from '../../i18n/locales/fr/translation.json';
import { createMuiTheme } from '../../lib/themes';
import { formatShortcutKey } from '../../lib/useShortcut';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { GlobalSearch } from './GlobalSearch';

const theme = createMuiTheme({ name: 'light', base: 'light' });

describe('GlobalSearch shortcut hint i18n', () => {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('min-width'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(async () => {
    await act(async () => {
      await i18n.changeLanguage('en');
    });
  });

  it('renders the localized shortcut hint with the interpolated shortcut key', async () => {
    await act(async () => {
      i18n.addResourceBundle('fr', 'translation', frTranslations, true, true);
      await i18n.changeLanguage('fr');
    });

    render(
      <ThemeProvider theme={theme}>
        <TestContext>
          <GlobalSearch />
        </TestContext>
      </ThemeProvider>
    );

    const shortcutKey = formatShortcutKey(store.getState().shortcuts.shortcuts.GLOBAL_SEARCH.key);
    const kbdElement = await screen.findByText(shortcutKey);

    expect(kbdElement.tagName).toBe('KBD');
    expect(kbdElement.parentElement).toHaveTextContent(`Appuyez sur${shortcutKey}pour rechercher`);
  });

  it('renders the English shortcut hint with the interpolated shortcut key by default', async () => {
    await act(async () => {
      await i18n.changeLanguage('en');
    });

    render(
      <ThemeProvider theme={theme}>
        <TestContext>
          <GlobalSearch />
        </TestContext>
      </ThemeProvider>
    );

    const shortcutKey = formatShortcutKey(store.getState().shortcuts.shortcuts.GLOBAL_SEARCH.key);
    const kbdElement = await screen.findByText(shortcutKey);

    expect(kbdElement.tagName).toBe('KBD');
    expect(kbdElement.parentElement).toHaveTextContent(`Press${shortcutKey}to search`);
  });
});
