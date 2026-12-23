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

// Imported up front so loading it below doesn't count against the test timeout.
import 'monaco-editor';
import { describe, expect, it } from 'vitest';
import { loadMonacoEditorForPlugins } from './index'; // this import will init window.pluginLib

describe('pluginLib variable', () => {
  it('should stay the same for plugin compatibility', async () => {
    // Plugins that use MonacoEditor get it loaded before they run.
    await loadMonacoEditorForPlugins(['pluginLib.MonacoEditor'], Date.now() + 30000);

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
