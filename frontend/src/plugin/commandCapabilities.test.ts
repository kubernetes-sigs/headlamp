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

import { PluginRunCommand } from '../components/App/runCommand';
import {
  commandCapabilityRegistration,
  createPluginRunCommand,
  findCommandCapability,
  getPluginClusterRegistrationArgValues,
  pluginSourceDigest,
  preparePluginCommandCapabilities,
} from './commandCapabilities';
import { PluginInfo } from './pluginsSlice';

const plugin: PluginInfo = {
  name: '@example/plugin',
  folderName: 'example-plugin',
  source: 'shipped',
  type: 'shipped',
  description: '',
  homepage: '',
};

describe('commandCapabilityRegistration', () => {
  const sourceDigest = 'a'.repeat(64);

  it('preserves package, bundle, path, and provenance', () => {
    expect(
      commandCapabilityRegistration(plugin, 'static-plugins/example-plugin', sourceDigest)
    ).toEqual({
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      path: 'static-plugins/example-plugin',
      source: 'shipped',
      type: 'shipped',
      sourceDigest,
    });
  });

  it('rejects incomplete inventory metadata', () => {
    expect(
      commandCapabilityRegistration({ ...plugin, source: undefined }, 'path', sourceDigest)
    ).toBeUndefined();
    expect(
      commandCapabilityRegistration({ ...plugin, folderName: undefined }, 'path', sourceDigest)
    ).toBeUndefined();
    expect(commandCapabilityRegistration(plugin, 'path', 'invalid')).toBeUndefined();
  });

  it('hashes the exact cached source', async () => {
    await expect(pluginSourceDigest('console.log("trusted");')).resolves.toBe(
      'dd746362bdf7510734ba74a34f15e2a6a625e7e044efb0bc38da54b7cc316084'
    );
  });
});

describe('findCommandCapability', () => {
  const capabilities = [
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      source: 'shipped' as const,
      capability: 'a'.repeat(64),
      clusterRegistrationProviders: ['example'],
    },
  ];

  it('matches both package and bundle identity', () => {
    expect(findCommandCapability(capabilities, plugin)).toBe('a'.repeat(64));
  });

  it('does not match a spoofed package or bundle', () => {
    expect(
      findCommandCapability(capabilities, { ...plugin, name: '@attacker/plugin' })
    ).toBeUndefined();
    expect(
      findCommandCapability(capabilities, { ...plugin, folderName: 'attacker' })
    ).toBeUndefined();
  });

  it('withholds registration from a same-identity plugin in another inventory', () => {
    const bridge = testRunner.fn();
    expect(getPluginClusterRegistrationArgValues(capabilities, plugin, bridge)).toEqual([
      ['registerCluster'],
      [expect.any(Function)],
    ]);
    expect(
      getPluginClusterRegistrationArgValues(
        capabilities,
        { ...plugin, source: 'user', type: 'user' },
        bridge
      )
    ).toEqual([[], []]);
  });
});

describe('preparePluginCommandCapabilities', () => {
  it('does not hash plugin sources outside Electron', async () => {
    const sourceDigest = testRunner.fn();

    await expect(
      preparePluginCommandCapabilities(
        undefined,
        [plugin],
        ['static-plugins/example-plugin'],
        ['plugin source'],
        sourceDigest
      )
    ).resolves.toEqual([]);
    expect(sourceDigest).not.toHaveBeenCalled();
  });

  it('registers source-bound claims through the Electron bridge', async () => {
    const capabilities = [
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        source: 'shipped',
        capability: 'secret',
        clusterRegistrationProviders: ['example'],
        githubOAuth: true,
      },
    ];
    const bridge = { register: testRunner.fn().mockResolvedValue(capabilities) };

    await expect(
      preparePluginCommandCapabilities(
        bridge,
        [plugin],
        ['static-plugins/example-plugin'],
        ['plugin source'],
        testRunner.fn().mockResolvedValue('a'.repeat(64))
      )
    ).resolves.toEqual(capabilities);
    expect(bridge.register).toHaveBeenCalledWith([
      expect.objectContaining({
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        sourceDigest: 'a'.repeat(64),
      }),
    ]);
  });
});

describe('createPluginRunCommand', () => {
  it('exposes only command, arguments, and empty options to plugins', () => {
    const parameters = null as unknown as Parameters<PluginRunCommand>;
    const publicParameters: [command: string, args: string[], options: Record<string, never>] =
      parameters;
    void publicParameters;
  });

  it('forwards the private capability through the captured bridge', () => {
    const internalRunCommand = testRunner.fn(() => ({
      stdout: {},
      stderr: {},
      on: testRunner.fn(),
    }));
    const send = testRunner.fn();
    const receive = testRunner.fn();
    const pluginRunCommand = createPluginRunCommand(
      'secret',
      internalRunCommand as any,
      {},
      send,
      receive
    );

    pluginRunCommand?.('examplectl', ['project', 'list'], {});

    expect(internalRunCommand).toHaveBeenCalledWith(
      'examplectl',
      ['project', 'list'],
      {},
      {},
      send,
      receive,
      'secret'
    );
  });

  it('does not create a bridge without a product capability', () => {
    expect(
      createPluginRunCommand(
        undefined,
        testRunner.fn() as any,
        {},
        testRunner.fn(),
        testRunner.fn()
      )
    ).toBeUndefined();
  });
});
