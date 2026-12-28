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
import { composeStories } from '@storybook/react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryHistory } from 'history';
import { Router } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../../lib/themes';
import { PluginInfo, setPluginSettings } from '../../../plugin/pluginsSlice';
import { HeadlampEventType } from '../../../redux/headlampEventSlice';
import store from '../../../redux/stores/store';
import { recordHeadlampEvents, TestContext } from '../../../test';
import { lightTheme } from '../defaultAppThemes';
import PluginSettings, { PluginSettingsPure } from './PluginSettings';
import * as pluginSettingsStories from './PluginSettings.stories';

vi.mock('../../../helpers/isElectron', () => ({
  isElectron: () => true,
}));

const theme = createMuiTheme({ name: lightTheme.name, base: 'light' });
const originalDesktopApi = window.desktopApi;

function createPlugins(count: number): PluginInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `plugin-${i}`,
    description: `Description for plugin ${i}`,
    isEnabled: true,
    isCompatible: true,
    isLoaded: true,
    type: 'user' as const,
    homepage: '',
  }));
}

function renderPluginSettings(
  props: Partial<React.ComponentProps<typeof PluginSettingsPure>> = {}
) {
  const defaultProps = {
    plugins: createPlugins(3),
    onSave: vi.fn(),
    onDelete: vi.fn(),
    ...props,
  };

  return render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <PluginSettingsPure {...defaultProps} />
      </ThemeProvider>
    </TestContext>
  );
}

describe('PluginSettingsPure', () => {
  it('sorts installed plugins alphabetically by displayed name', () => {
    renderPluginSettings({
      plugins: [
        { ...createPlugins(1)[0], name: '@scope/zeta' },
        { ...createPlugins(1)[0], name: 'alpha' },
        { ...createPlugins(1)[0], name: 'plugin 10' },
        { ...createPlugins(1)[0], name: 'plugin 2' },
        { ...createPlugins(1)[0], name: 'Beta' },
        { ...createPlugins(1)[0], name: 'beta' },
      ],
    });

    expect(
      Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map(row => row.textContent)
    ).toEqual([
      expect.stringContaining('alpha'),
      expect.stringContaining('Beta'),
      expect.stringContaining('beta'),
      expect.stringContaining('plugin 2'),
      expect.stringContaining('plugin 10'),
      expect.stringContaining('zeta'),
    ]);
    expect(screen.queryByRole('button', { name: 'Save & Apply' })).toBeNull();
  });

  it('runs the packaged-desktop story interaction against a populated table', async () => {
    const { PackagedDesktopDevelopmentMode } = composeStories(pluginSettingsStories);
    const { container } = render(
      <ThemeProvider theme={theme}>
        <PackagedDesktopDevelopmentMode />
      </ThemeProvider>
    );
    expect(screen.getByRole('table')).toBeTruthy();
    if (!PackagedDesktopDevelopmentMode.play) throw new Error('Expected the story interaction');
    await PackagedDesktopDevelopmentMode.play({ canvasElement: container });
  });

  it.each([false, true])(
    'shows one back link above all sections and restores the previous route, development mode=%s',
    async showDevelopmentPluginsSetting => {
      const history = createMemoryHistory({
        initialEntries: ['/c/main/pods?filter=web', '/settings/plugins'],
        initialIndex: 1,
      });
      render(
        <TestContext>
          <Router history={history}>
            <ThemeProvider theme={theme}>
              <PluginSettingsPure
                plugins={createPlugins(1)}
                onSave={vi.fn()}
                showDevelopmentPluginsSetting={showDevelopmentPluginsSetting}
              />
            </ThemeProvider>
          </Router>
        </TestContext>
      );

      const back = screen.getByRole('button', { name: 'Back' });
      const heading = screen.getByRole('heading', {
        name: 'Plugin Settings',
        level: 1,
      });
      expect(back.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(history.location.pathname).toBe('/settings/plugins');
      await userEvent.click(back);
      expect(history.location.pathname).toBe('/c/main/pods');
      expect(history.location.search).toBe('?filter=web');
    }
  );

  it.each([false, true])(
    'keeps installed plugins first and developer controls collapsed, enabled=%s',
    async developmentPluginsEnabled => {
      renderPluginSettings({
        showDevelopmentPluginsSetting: true,
        developmentPluginsEnabled,
      });
      const pageHeading = screen.getByRole('heading', { name: 'Plugin Settings', level: 1 });
      expect(screen.getByRole('heading', { name: 'Installed Plugins', level: 2 })).toBeVisible();
      const advanced = screen.getByRole('button', { name: /^Advanced/ });
      expect(advanced).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByRole('checkbox', { name: 'Load development plugins' })).toBeNull();
      if (developmentPluginsEnabled)
        expect(advanced).toHaveTextContent('Development plugins enabled');
      else expect(advanced).not.toHaveTextContent('Development plugins enabled');
      await userEvent.click(advanced);
      const toggle = screen.getByRole('checkbox', { name: 'Load development plugins' });
      expect(screen.getAllByRole('heading', { level: 1 })).toEqual([pageHeading]);
      expect(
        pageHeading.compareDocumentPosition(screen.getByRole('table')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        screen.getByRole('table').compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(toggle).toHaveProperty('checked', developmentPluginsEnabled);
    }
  );

  let confirmSpy: { mockRestore: () => void } | undefined;

  afterEach(() => {
    confirmSpy?.mockRestore();
    confirmSpy = undefined;
  });

  it.each([0, 1])(
    'keeps one list heading when the inventory becomes empty, initial plugins=%i',
    async count => {
      confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      renderPluginSettings({ plugins: createPlugins(count) });
      if (count) {
        await userEvent.click(screen.getByRole('button', { name: 'Delete Plugin' }));
      }

      expect(screen.queryByRole('table')).not.toBeInTheDocument();
      const headings = screen.getAllByRole('heading', { name: 'Installed Plugins', level: 2 });
      expect(headings).toHaveLength(1);
      expect(headings[0]).toBeVisible();
    }
  );

  it('renders the delete button for each plugin', () => {
    renderPluginSettings();

    const deleteButtons = screen.getAllByLabelText('Delete Plugin');
    expect(deleteButtons).toHaveLength(3);
  });

  it('gives each enable switch an accessible name', () => {
    renderPluginSettings();

    for (const name of ['plugin-0', 'plugin-1', 'plugin-2']) {
      expect(screen.getByRole('checkbox', { name: `Toggle ${name}` })).toBeInTheDocument();
    }
  });

  it('enables local plugin development', async () => {
    const onDevelopmentPluginsChange = vi.fn();
    renderPluginSettings({
      showDevelopmentPluginsSetting: true,
      developmentPluginsEnabled: false,
      onDevelopmentPluginsChange,
    });

    await userEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
    const pluginDevelopmentMode = screen.getByRole('checkbox', {
      name: 'Load development plugins',
    });
    expect(pluginDevelopmentMode).not.toBeChecked();
    expect(pluginDevelopmentMode).toHaveAccessibleDescription(
      'Load plugins from your local development directory. Only enable this when you trust every plugin in that directory.'
    );

    await userEvent.click(pluginDevelopmentMode);

    expect(onDevelopmentPluginsChange).toHaveBeenCalledWith(true);
  });

  it('explains globally blocked development plugins to keyboard users', async () => {
    renderPluginSettings({
      plugins: [
        {
          ...createPlugins(1)[0],
          type: 'development',
          source: 'development',
          isEnabled: true,
          isLoaded: false,
          isDevelopmentModeBlocked: true,
        },
      ],
    });

    const blockedStatus = screen.getByRole('note', {
      name: 'Not Loaded. Enable "Load development plugins" in Advanced to load this plugin',
    });
    act(() => blockedStatus.focus());

    expect(blockedStatus).toHaveFocus();
    expect(
      await screen.findByRole('tooltip', {
        name: 'Enable "Load development plugins" in Advanced to load this plugin',
      })
    ).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Toggle plugin-0' })).toBeNull();
  });

  it('reveals Advanced directly from a blocked development plugin without enabling it', async () => {
    const onDevelopmentPluginsChange = vi.fn();
    renderPluginSettings({
      showDevelopmentPluginsSetting: true,
      onDevelopmentPluginsChange,
      plugins: [
        {
          ...createPlugins(1)[0],
          type: 'development',
          isLoaded: false,
          isDevelopmentModeBlocked: true,
        },
      ],
    });
    const blocked = screen.getByRole('button', {
      name: 'Not Loaded. Enable "Load development plugins" in Advanced to load this plugin',
    });
    const advanced = screen.getByRole('button', { name: /^Advanced/ });
    await userEvent.click(blocked);
    expect(advanced).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(advanced).toHaveFocus());
    expect(screen.getByRole('checkbox', { name: 'Load development plugins' })).not.toBeChecked();
    expect(onDevelopmentPluginsChange).not.toHaveBeenCalled();
  });

  it('calls onDelete when delete is confirmed', () => {
    const onDelete = vi.fn();
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    renderPluginSettings({ plugins: createPlugins(2), onDelete });

    const deleteButtons = screen.getAllByLabelText('Delete Plugin');
    fireEvent.click(deleteButtons[0]);

    expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ name: 'plugin-0' }));
  });

  it('does not call onDelete when delete is cancelled', () => {
    const onDelete = vi.fn();
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    renderPluginSettings({ plugins: createPlugins(2), onDelete });

    const deleteButtons = screen.getAllByLabelText('Delete Plugin');
    fireEvent.click(deleteButtons[0]);

    expect(onDelete).not.toHaveBeenCalled();
  });

  it('removes the plugin from the list after deletion', () => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    renderPluginSettings();

    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(3);

    fireEvent.click(screen.getAllByLabelText('Delete Plugin')[0]);

    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(2);
  });

  it('can delete multiple plugins consecutively', () => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    renderPluginSettings();

    fireEvent.click(screen.getAllByLabelText('Delete Plugin')[0]);
    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(2);

    fireEvent.click(screen.getAllByLabelText('Delete Plugin')[0]);
    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(1);
  });

  it('does not show delete button for shipped plugins', () => {
    const plugins: PluginInfo[] = [
      {
        name: 'shipped-plugin',
        description: 'A shipped plugin',
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'shipped',
        homepage: '',
      },
      {
        name: 'user-plugin',
        description: 'A user plugin',
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'user',
        homepage: '',
      },
    ];

    renderPluginSettings({ plugins });

    const deleteButtons = screen.getAllByLabelText('Delete Plugin');
    expect(deleteButtons).toHaveLength(1);
  });

  it('only removes the matching version when plugins share a name', () => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    const plugins: PluginInfo[] = [
      {
        name: 'shared-name',
        description: 'User version',
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'user',
        homepage: '',
      },
      {
        name: 'shared-name',
        description: 'Development version',
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'development',
        homepage: '',
      },
    ];

    renderPluginSettings({ plugins });

    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(2);

    fireEvent.click(screen.getAllByLabelText('Delete Plugin')[0]);

    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(1);
  });

  it('restores the row when onDelete fails', async () => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onDelete = vi.fn().mockRejectedValue(new Error('boom'));

    renderPluginSettings({ plugins: createPlugins(2), onDelete });

    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(2);

    fireEvent.click(screen.getAllByLabelText('Delete Plugin')[0]);

    // Wait for the async onDelete rejection to be handled and the row to be restored.
    await waitFor(() => {
      expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(2);
    });
  });

  it('does not show Save & Apply after deleting a plugin without toggle changes', async () => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    renderPluginSettings({ plugins: createPlugins(2) });

    expect(screen.queryByRole('button', { name: 'Save & Apply' })).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByLabelText('Delete Plugin')[0]);

    await waitFor(() => {
      expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(1);
    });
    expect(screen.queryByRole('button', { name: 'Save & Apply' })).not.toBeInTheDocument();
  });

  it('keeps Save & Apply visible when another plugin was toggled before deleting', async () => {
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    renderPluginSettings({ plugins: createPlugins(2) });

    fireEvent.click(screen.getByRole('checkbox', { name: 'Toggle plugin-1' }));
    expect(screen.getByRole('button', { name: 'Save & Apply' })).toBeInTheDocument();

    fireEvent.click(screen.getAllByLabelText('Delete Plugin')[0]);

    await waitFor(() => {
      expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(1);
    });
    expect(screen.getByRole('button', { name: 'Save & Apply' })).toBeInTheDocument();
  });

  it('updates rendered plugins when the plugins prop changes after mount', async () => {
    const initialPlugins = createPlugins(1);
    const updatedPlugins = createPlugins(2);
    const onSave = vi.fn();

    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsPure plugins={initialPlugins} onSave={onSave} />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(1);

    rerender(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettingsPure plugins={updatedPlugins} onSave={onSave} />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => {
      expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(2);
    });
    expect(screen.queryByRole('button', { name: 'Save & Apply' })).not.toBeInTheDocument();
  });

  it('clears pending toggles and deletions when props.plugins changes away and back (A -> B -> A)', async () => {
    const onSave = vi.fn();
    const listA = createPlugins(2);
    const listB: PluginInfo[] = [
      {
        ...createPlugins(1)[0],
        name: 'other-plugin',
        description: 'Different plugin list',
      },
    ];

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { rerender } = render(
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsPure plugins={listA} onSave={onSave} />
          </ThemeProvider>
        </TestContext>
      );

      // Toggle the first plugin and delete the second plugin while viewing list A.
      const switches = screen.getAllByRole('checkbox');
      await userEvent.click(switches[0]);
      expect(switches[0]).not.toBeChecked();
      expect(screen.getByRole('button', { name: 'Save & Apply' })).toBeInTheDocument();

      const deleteButtons = screen.getAllByLabelText('Delete Plugin');
      await userEvent.click(deleteButtons[1]);
      expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(1);

      // Switch to list B, then back to list A.
      rerender(
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsPure plugins={listB} onSave={onSave} />
          </ThemeProvider>
        </TestContext>
      );
      expect(screen.getByText('other-plugin')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Save & Apply' })).not.toBeInTheDocument();

      rerender(
        <TestContext>
          <ThemeProvider theme={theme}>
            <PluginSettingsPure plugins={listA} onSave={onSave} />
          </ThemeProvider>
        </TestContext>
      );

      await waitFor(() => {
        expect(screen.getAllByLabelText('Delete Plugin')).toHaveLength(2);
      });
      const restoredSwitches = screen.getAllByRole('checkbox');
      expect(restoredSwitches[0]).toBeChecked();
      expect(screen.queryByRole('button', { name: 'Save & Apply' })).not.toBeInTheDocument();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('renders a fallback chip label when plugin.type is unrecognized', () => {
    renderPluginSettings({
      plugins: [
        {
          ...createPlugins(1)[0],
          type: 'custom-type' as any,
        },
      ],
    });

    expect(screen.getByText('custom-type')).toBeInTheDocument();
  });

  it('renders Origin as a link only for http/https URLs and rejects dangerous schemes', () => {
    const plugins: PluginInfo[] = [
      {
        name: 'safe-plugin',
        description: 'Safe plugin',
        origin: 'ArtifactHub',
        homepage: 'https://artifacthub.io/packages/headlamp/example/safe',
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'user',
      },
      {
        name: 'xss-homepage-plugin',
        description: 'Untrusted homepage',
        origin: 'EvilVendor',
        homepage: 'javascript:alert(1)',
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'user',
      },
      {
        name: 'xss-repo-fallback-plugin',
        description: 'Unsafe homepage with safe repo fallback',
        origin: 'FallbackVendor',
        homepage: 'javascript:alert(2)',
        repository: { url: 'https://github.com/example/plugin' },
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'user',
      },
      {
        name: 'data-repo-plugin',
        description: 'Untrusted repo url',
        origin: 'DataVendor',
        homepage: '',
        repository: { url: 'data:text/html,<script>alert(1)</script>' },
        isEnabled: true,
        isCompatible: true,
        isLoaded: true,
        type: 'user',
      },
    ];

    renderPluginSettings({ plugins });

    expect(screen.getByRole('link', { name: 'ArtifactHub' })).toHaveAttribute(
      'href',
      'https://artifacthub.io/packages/headlamp/example/safe'
    );
    expect(screen.getByRole('link', { name: 'FallbackVendor' })).toHaveAttribute(
      'href',
      'https://github.com/example/plugin'
    );

    expect(screen.getByText('EvilVendor')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'EvilVendor' })).not.toBeInTheDocument();

    expect(screen.getByText('DataVendor')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'DataVendor' })).not.toBeInTheDocument();
  });

  it('handles non-string metadata without throwing and falls back to a valid repository URL', () => {
    const base = createPlugins(1)[0];
    renderPluginSettings({
      plugins: [
        {
          ...base,
          name: 'non-string-homepage-fallback',
          origin: 'MalformedHomepageVendor',
          homepage: 42 as any,
          repository: { url: 'https://github.com/example/non-string-fallback' },
        },
        {
          ...base,
          name: 'non-string-both',
          origin: 'MalformedBothVendor',
          homepage: 42 as any,
          repository: { url: { href: 'https://example.com' } as any },
        },
      ],
    });

    expect(screen.getByRole('link', { name: 'MalformedHomepageVendor' })).toHaveAttribute(
      'href',
      'https://github.com/example/non-string-fallback'
    );
    expect(screen.getByText('MalformedBothVendor')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'MalformedBothVendor' })).not.toBeInTheDocument();
  });
});

describe('PluginSettings events', () => {
  afterEach(() => {
    window.desktopApi = originalDesktopApi;
  });

  it('loads and updates Plugin Development Mode through the desktop bridge', async () => {
    const send = vi.fn();
    const unsubscribe = vi.fn();
    let receiveDevelopmentPlugins: ((enabled: boolean) => void) | undefined;
    window.desktopApi = {
      isDevelopment: false,
      send,
      receive: vi.fn((channel: string, callback: (enabled: boolean) => void) => {
        if (channel === 'development-plugins') {
          receiveDevelopmentPlugins = callback;
        }
        return unsubscribe;
      }),
    } as any;

    const { unmount } = render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettings />
        </ThemeProvider>
      </TestContext>
    );

    expect(window.desktopApi.receive).toHaveBeenCalledWith(
      'development-plugins',
      expect.any(Function)
    );
    expect(send).toHaveBeenCalledWith('request-development-plugins');

    act(() => receiveDevelopmentPlugins?.(true));
    expect(screen.getByRole('button', { name: /^Advanced/ })).toHaveTextContent(
      'Development plugins enabled'
    );
    await userEvent.click(screen.getByRole('button', { name: /^Advanced/ }));
    expect(await screen.findByRole('checkbox', { name: 'Load development plugins' })).toBeChecked();

    await userEvent.click(screen.getByRole('checkbox', { name: 'Load development plugins' }));
    expect(send).toHaveBeenCalledWith('set-development-plugins', false);

    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('hides packaged-only controls in Electron development mode', () => {
    const send = vi.fn();
    window.desktopApi = { isDevelopment: true, send } as any;

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettings />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByRole('checkbox', { name: 'Load development plugins' })).toBeNull();
    expect(send).not.toHaveBeenCalledWith('request-development-plugins');
  });

  it('dispatches PLUGIN_LIST_VIEW with the configured plugins', async () => {
    const plugins = createPlugins(2);
    store.dispatch(setPluginSettings(plugins));
    const events = recordHeadlampEvents();

    render(
      <TestContext>
        <ThemeProvider theme={theme}>
          <PluginSettings />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => {
      expect(events.filter(e => e.type === HeadlampEventType.PLUGIN_LIST_VIEW)).toEqual([
        { type: HeadlampEventType.PLUGIN_LIST_VIEW, data: { plugins } },
      ]);
    });
  });
});
