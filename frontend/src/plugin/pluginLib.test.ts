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

import { loader } from '@monaco-editor/react';
import { describe, expect, it, vi } from 'vitest';
import { loadMonacoEditorForPlugins, loadMuiLabForPlugins } from './index'; // this import will init window.pluginLib

describe('pluginLib variable', () => {
  it('should stay the same for plugin compatibility', async () => {
    // Plugins that use MonacoEditor or MuiLab get them loaded before they run.
    const initSpy = vi
      .spyOn(loader, 'init')
      .mockResolvedValue({ editor: {} } as unknown as Awaited<ReturnType<typeof loader.init>>);
    try {
      await Promise.all([
        loadMonacoEditorForPlugins(['pluginLib.MonacoEditor'], Date.now() + 30000),
        loadMuiLabForPlugins(['pluginLib.MuiLab'], Date.now() + 30000),
      ]);
    } finally {
      initSpy.mockRestore();
    }

    const externalLibs = [
      'Iconify',
      'Lodash',
      'MonacoEditor',
      'MuiCore',
      'MuiLab',
      'MuiMaterial',
      'MuiStyles',
      'Notistack',
      'React',
      'ReactDOM',
      'ReactJSX',
      'ReactMonacoEditor',
      'ReactRedux',
      'ReactRouter',
      'Recharts',
    ];
    // External libraries that we bundle can have different values per OS
    // So we're just going to check if they're present or not
    externalLibs.forEach(lib => {
      window.pluginLib[lib] = window.pluginLib[lib] ? 'Present' : 'Missing';
    });

    await expect(window.pluginLib).toMatchFileSnapshot('__snapshots__/pluginLib.snapshot');
  });

  it('does not expose private rejected-import rollback to plugins', () => {
    expect(window.pluginLib.stateless).not.toHaveProperty('removeStatelessClusterKubeconfigRow');
  });

  it('should not expose queryClient to plugins', () => {
    // queryClient is an internal singleton that plugins must not access directly.
    // Exposing it lets plugins invalidate or mutate queries belonging to other
    // plugins or to Headlamp core, breaking isolation and causing subtle bugs.
    // It's an implementation detail of our pluginLib that plugins must not rely on.
    expect(window.pluginLib).not.toHaveProperty('queryClient');
  });

  it('does not allow plugins to intercept pre-open registration', () => {
    const windowDescriptor = Object.getOwnPropertyDescriptor(window, 'pluginLib');
    const registrationDescriptor = Object.getOwnPropertyDescriptor(
      window.pluginLib,
      'registerClusterProviderPreOpen'
    );

    expect(windowDescriptor).toMatchObject({ configurable: false, writable: false });
    expect(registrationDescriptor).toMatchObject({ configurable: false, writable: false });
  });
});
