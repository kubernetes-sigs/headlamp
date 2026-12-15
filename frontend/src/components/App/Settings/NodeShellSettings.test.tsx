/*
 * Copyright 2026 The Kubernetes Authors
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
import { fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClusterSettings,
  loadClusterSettings,
  storeClusterSettings,
} from '../../../helpers/clusterSettings';
import { createMuiTheme } from '../../../lib/themes';
import type { AdminSettingsState, DisplayMode } from '../../../settings/adminSettingsSlice';
import { initialAdminSettingsState } from '../../../settings/adminSettingsSlice';
import { lightTheme } from '../defaultAppThemes';
import NodeShellSettings from './NodeShellSettings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key.split('|')[1] || key,
  }),
}));

const CLUSTER = 'my-cluster';
const IMAGE_PATH = 'clusters.*.nodeShellTerminal.linuxImage';
const ENABLED_PATH = 'clusters.*.nodeShellTerminal.isEnabled';

const adminDefaults = {
  clusters: {
    '*': { nodeShellTerminal: { linuxImage: 'admin-image:1', isEnabled: false } },
  },
};

function renderSettings(
  adminSettings: Partial<AdminSettingsState>,
  clusterSettings: ClusterSettings = {}
) {
  const setClusterSettings = vi.fn<React.Dispatch<React.SetStateAction<ClusterSettings>>>();
  const store = configureStore({
    reducer: (state: any) => state,
    preloadedState: {
      config: { settings: {} },
      adminSettings: { ...initialAdminSettingsState, ...adminSettings },
    } as any,
  });

  render(
    <Provider store={store}>
      <ThemeProvider theme={createMuiTheme(lightTheme)}>
        <NodeShellSettings
          cluster={CLUSTER}
          clusterSettings={clusterSettings}
          setClusterSettings={setClusterSettings}
        />
      </ThemeProvider>
    </Provider>
  );

  return setClusterSettings;
}

const linuxImageInput = () => screen.getByLabelText('Linux image');
const nodeShellSwitch = () => screen.getByRole('checkbox', { name: 'Enable Node Shell' });

describe('NodeShellSettings admin-managed settings', () => {
  it('uses the user value when no admin settings are configured', () => {
    renderSettings({}, { nodeShellTerminal: { linuxImage: 'user-image:2', isEnabled: true } });

    expect(linuxImageInput()).toHaveValue('user-image:2');
    expect(linuxImageInput()).toBeEnabled();
    expect(nodeShellSwitch()).toBeChecked();
  });

  it('prefers the user value over the admin default in normal mode', () => {
    renderSettings(
      { defaults: adminDefaults },
      { nodeShellTerminal: { linuxImage: 'user-image:2', isEnabled: true } }
    );

    expect(linuxImageInput()).toHaveValue('user-image:2');
    expect(linuxImageInput()).toBeEnabled();
    expect(nodeShellSwitch()).toBeChecked();
  });

  it('falls back to the admin default when the user has no value', () => {
    renderSettings({ defaults: adminDefaults });

    expect(linuxImageInput()).toHaveValue('admin-image:1');
    expect(nodeShellSwitch()).not.toBeChecked();
  });

  it('forces the admin value and disables the field when the setting is disabled', () => {
    const display: Record<string, DisplayMode> = {
      [IMAGE_PATH]: 'disabled',
      [ENABLED_PATH]: 'disabled',
    };

    renderSettings(
      { defaults: adminDefaults, display },
      { nodeShellTerminal: { linuxImage: 'user-image:2', isEnabled: true } }
    );

    expect(linuxImageInput()).toHaveValue('admin-image:1');
    expect(linuxImageInput()).toBeDisabled();
    expect(nodeShellSwitch()).not.toBeChecked();
    expect(nodeShellSwitch()).toBeDisabled();
  });

  it('does not render settings hidden by the admin', () => {
    const display: Record<string, DisplayMode> = {
      [IMAGE_PATH]: 'hidden',
      [ENABLED_PATH]: 'hidden',
    };

    renderSettings(
      { defaults: adminDefaults, display },
      { nodeShellTerminal: { linuxImage: 'user-image:2', isEnabled: true } }
    );

    expect(screen.queryByLabelText('Linux image')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Enable Node Shell' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Namespace')).toBeInTheDocument();
  });

  it('prefers a cluster-defined value over the admin default', () => {
    renderSettings({
      defaults: adminDefaults,
      clusterDefinedSettings: [CLUSTER],
      clusterSettings: { [CLUSTER]: { nodeShellTerminal: { linuxImage: 'cluster-image:3' } } },
    });

    expect(linuxImageInput()).toHaveValue('cluster-image:3');
  });
});

describe('NodeShellSettings host chroot option', () => {
  afterEach(() => {
    localStorage.removeItem('cluster_settings.my-cluster');
  });

  it('defaults host chroot to off and persists it when enabled', () => {
    const setClusterSettings = renderSettings({});
    const toggle = screen.getByRole('checkbox', { name: /Chroot to host$/ });

    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);

    expect(setClusterSettings).toHaveBeenCalledTimes(1);
    const update = setClusterSettings.mock.calls[0][0];
    if (typeof update !== 'function') {
      throw new Error('Expected a functional cluster settings updater');
    }
    const settings = update({});
    expect(settings).toEqual({ nodeShellTerminal: { chrootHostRoot: true } });

    storeClusterSettings(CLUSTER, settings);
    expect(loadClusterSettings(CLUSTER)).toEqual(settings);
  });

  it.each([false, true])(
    'toggles host chroot from %s while preserving other settings',
    chrootHostRoot => {
      const settings: ClusterSettings = {
        defaultNamespace: 'app',
        nodeShellTerminal: {
          isEnabled: true,
          linuxImage: 'busybox',
          namespace: 'kube-system',
          chrootHostRoot,
        },
        podDebugTerminal: { isEnabled: false, debugImage: 'alpine' },
      };
      const setClusterSettings = renderSettings({}, settings);
      const toggle = screen.getByRole('checkbox', { name: /Chroot to host$/ });

      expect(toggle).toHaveProperty('checked', chrootHostRoot);
      fireEvent.click(toggle);

      expect(setClusterSettings).toHaveBeenCalledTimes(1);
      const update = setClusterSettings.mock.calls[0][0];
      if (typeof update !== 'function') {
        throw new Error('Expected a functional cluster settings updater');
      }
      const latestSettings = { ...settings, currentName: 'Production' };
      expect(update(latestSettings)).toEqual({
        ...latestSettings,
        nodeShellTerminal: { ...settings.nodeShellTerminal, chrootHostRoot: !chrootHostRoot },
      });
    }
  );
});
