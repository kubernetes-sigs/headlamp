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

import yargs from 'yargs';
import { isProtocolUrl } from './protocol';

export function parseCommandLine(argv: string[], onListPlugins: () => void) {
  return yargs(argv)
    .parserConfiguration({ 'duplicate-arguments-array': false })
    .command('list-plugins', 'List all static and user-added plugins.', () => {}, onListPlugins)
    .command<{ kubeconfig?: string }>('$0 [kubeconfig]', 'Start Headlamp', command =>
      command.positional('kubeconfig', {
        describe:
          'Path to the kube config file (uses the default kube config location if not specified)',
        type: 'string',
      })
    )
    .options({
      headless: {
        describe: 'Open Headlamp in the default web browser instead of its app window',
        type: 'boolean',
      },
      'disable-gpu': {
        describe: 'Disable use of GPU. For people who may have buggy graphics drivers',
        type: 'boolean',
      },
      'watch-plugins-changes': {
        describe: 'Reloads plugins when there are changes to them or their directory',
        type: 'boolean',
      },
      'cache-enabled': {
        describe: 'Enable the backend Kubernetes cache',
        type: 'boolean',
      },
      'default-dark-theme': {
        describe: 'Default Headlamp theme when the user prefers dark mode',
        type: 'string',
      },
      'default-light-theme': {
        describe: 'Default Headlamp theme when the user prefers light mode',
        type: 'string',
      },
      'force-theme': {
        describe: 'Force a specific Headlamp theme',
        type: 'string',
      },
      'log-level': {
        describe: 'Backend log verbosity',
        type: 'string',
      },
      'node-shell-image': {
        describe: 'Default image used for node shell pods',
        type: 'string',
      },
      'node-shell-namespace': {
        describe: 'Default namespace used for node shell pods',
        type: 'string',
      },
      'pod-debug-image': {
        describe: 'Default image used for pod debug containers',
        type: 'string',
      },
      port: {
        describe: 'Port for the backend server to listen on',
        type: 'number',
        default: 4466,
      },
      'remote-debugging-port': {
        describe:
          'Enable Chromium remote debugging on the given port (defaults to 9222 if no port is provided)',
        type: 'number',
      },
    })
    .help()
    .parseSync();
}

export function commandLineArguments(argv: string[], defaultApp: boolean): string[] {
  const args = argv.slice(1);
  if (!defaultApp) {
    return args;
  }

  const appPathIndex = args.findIndex(arg => !arg.startsWith('-'));
  return appPathIndex === -1 ? args : args.filter((_, index) => index !== appPathIndex);
}

export function kubeconfigFromCommandLine(
  kubeconfig: unknown,
  protocolScheme: string
): string | undefined {
  if (typeof kubeconfig !== 'string' || kubeconfig === '') {
    return undefined;
  }

  return isProtocolUrl(kubeconfig, protocolScheme) ? undefined : kubeconfig;
}
