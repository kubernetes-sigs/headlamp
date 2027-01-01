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

import crypto from 'crypto';
import type { BrowserWindow } from 'electron';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, Mock, vi } from 'vitest';

const {
  defaultPluginsDirMock,
  defaultUserPluginsDirMock,
  getShellEnvironmentMock,
  pluginManagementPaths,
  preparePluginExecutableMock,
  preparePluginScriptMock,
  removePreparedPluginExecutableMock,
  removePreparedPluginScriptMock,
  spawnMock,
  showMessageBoxSyncMock,
  verifyPluginInstallationIntegrityMock,
} = vi.hoisted(() => ({
  defaultPluginsDirMock: vi.fn(() => '/plugins/default'),
  defaultUserPluginsDirMock: vi.fn(() => '/plugins/user'),
  getShellEnvironmentMock: vi.fn(),
  pluginManagementPaths: { prepared: '/plugins/prepared' },
  preparePluginExecutableMock: vi.fn(),
  preparePluginScriptMock: vi.fn(),
  removePreparedPluginExecutableMock: vi.fn(),
  removePreparedPluginScriptMock: vi.fn(),
  spawnMock: vi.fn(),
  showMessageBoxSyncMock: vi.fn(),
  verifyPluginInstallationIntegrityMock: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: class {},
  dialog: { showMessageBoxSync: showMessageBoxSyncMock },
}));

vi.mock('cross-spawn', () => ({
  default: spawnMock,
}));
import { loadSettings, saveSettings } from './settings';

vi.mock('@headlamp-k8s/pluginctl/plugin-management', () => ({
  defaultPluginsDir: defaultPluginsDirMock,
  defaultUserPluginsDir: defaultUserPluginsDirMock,
  preparedPluginScriptsPath() {
    return pluginManagementPaths.prepared;
  },
  preparePluginExecutable: preparePluginExecutableMock,
  preparePluginScript: preparePluginScriptMock,
  removePreparedPluginExecutable: removePreparedPluginExecutableMock,
  removePreparedPluginScript: removePreparedPluginScriptMock,
  verifyPluginInstallationIntegrity: verifyPluginInstallationIntegrityMock,
}));

vi.mock('./settings', () => ({
  loadSettings: vi.fn(() => ({
    confirmedCommands: { 'minikube start': true, 'gh auth': true, 'az account': true },
  })),
  saveSettings: vi.fn(),
  SETTINGS_PATH: '/fake/settings.json',
}));

vi.mock('./i18next.config', () => ({
  default: { t: (s: string) => s },
}));

const shellEnvironment = { PATH: '/opt/homebrew/bin:/usr/bin', SHELL: '/bin/zsh' };

vi.mock('./main', () => ({
  getShellEnvironment: getShellEnvironmentMock,
}));

import {
  addRunCmdConsent,
  applyCommandEnvironment,
  checkCommandConsent,
  checkPermissionSecret,
  createProductCommandCapabilities,
  environmentOverrides,
  handleRunCommand,
  removeRunCmdConsent,
  revokeRunCmdCapabilities,
  setupRunCmdHandlers,
  systemCommandEnvironment,
  validateCommandData,
  verifyPluginCommandPolicies,
} from './runCmd';

describe('verifyPluginCommandPolicies', () => {
  const source = 'console.log("trusted");';
  const sourceDigest = crypto.createHash('sha256').update(source).digest('hex');
  const policies = [
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      source: 'shipped' as const,
      grants: [{ tool: 'examplectl', args: ['project', 'list'] }],
    },
  ];
  const registrations = [
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      path: 'static-plugins/example-plugin',
      source: 'shipped',
      type: 'shipped',
      sourceDigest,
    },
  ];

  it('accepts an exact package identity from a regular shipped bundle', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-policy-'));
    const bundle = path.join(root, 'example-plugin');
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, 'package.json'), '{"name":"@example/plugin"}');
    fs.writeFileSync(path.join(bundle, 'main.js'), source);
    try {
      const result = await verifyPluginCommandPolicies(policies, registrations, {
        development: path.join(root, 'development'),
        user: path.join(root, 'user'),
        shipped: root,
      });
      expect(result).toEqual(policies);
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  });

  it('rejects missing, spoofed, or escaping shipped identities', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-policy-'));
    const bundle = path.join(root, 'example-plugin');
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, 'package.json'), '{"name":"@attacker/plugin"}');
    fs.writeFileSync(path.join(bundle, 'main.js'), source);
    try {
      const roots = {
        development: path.join(root, 'development'),
        user: path.join(root, 'user'),
        shipped: root,
      };
      expect(await verifyPluginCommandPolicies(policies, registrations, roots)).toEqual([]);
      expect(
        await verifyPluginCommandPolicies(
          [{ ...policies[0], bundleName: '../example-plugin' }],
          registrations,
          roots
        )
      ).toEqual([]);
      expect(
        await verifyPluginCommandPolicies(policies, registrations, {
          ...roots,
          shipped: path.join(root, 'missing'),
        })
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  });

  it('fails closed when Electron resourcesPath is unavailable', async () => {
    const resourcesPathDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(await verifyPluginCommandPolicies(policies, registrations)).toEqual([]);
    } finally {
      if (resourcesPathDescriptor) {
        Object.defineProperty(process, 'resourcesPath', resourcesPathDescriptor);
      } else {
        Reflect.deleteProperty(process, 'resourcesPath');
      }
    }
  });

  it('requires matching app-owned Artifact Hub provenance for managed plugins', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-policy-'));
    const bundle = path.join(root, 'example-plugin');
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, 'package.json'), '{"name":"@example/plugin"}');
    fs.writeFileSync(path.join(bundle, 'main.js'), source);
    const managedPolicy = {
      ...policies[0],
      source: 'user' as const,
      artifactHub: {
        repository: 'headlamp-plugins',
        package: 'headlamp_minikube',
        packageId: 'fbc182b5-eb90-42b7-ace8-62a7576abafd',
        repositoryId: '767e1f40-ee09-401b-b8d4-930740da5a8a',
      },
    };
    const roots = {
      development: path.join(root, 'development'),
      user: root,
      shipped: path.join(root, 'shipped'),
    };
    const userRegistrations = registrations.map(registration => ({
      ...registration,
      path: 'user-plugins/example-plugin',
      source: 'user',
      type: 'user',
    }));
    try {
      verifyPluginInstallationIntegrityMock.mockResolvedValueOnce(false);
      expect(await verifyPluginCommandPolicies([managedPolicy], userRegistrations, roots)).toEqual(
        []
      );
      expect(verifyPluginInstallationIntegrityMock).toHaveBeenCalledWith(
        bundle,
        managedPolicy.artifactHub
      );

      verifyPluginInstallationIntegrityMock.mockResolvedValueOnce(true);
      expect(await verifyPluginCommandPolicies([managedPolicy], userRegistrations, roots)).toEqual([
        managedPolicy,
      ]);
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  });

  it('rejects a capability when cached source differs from on-disk main.js', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-policy-'));
    const bundle = path.join(root, 'example-plugin');
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, 'package.json'), '{"name":"@example/plugin"}');
    fs.writeFileSync(path.join(bundle, 'main.js'), 'console.log("restored");');
    try {
      await expect(
        verifyPluginCommandPolicies(policies, registrations, {
          development: path.join(root, 'development'),
          user: path.join(root, 'user'),
          shipped: root,
        })
      ).resolves.toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true });
    }
  });

  it('rejects malformed discovery metadata without throwing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-metadata-'));
    const bundle = path.join(root, 'example-plugin');
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, 'package.json'), '{"name":"@example/plugin"}');
    fs.writeFileSync(path.join(bundle, 'main.js'), source);
    const roots = {
      development: path.join(root, 'development'),
      user: path.join(root, 'user'),
      shipped: root,
    };
    try {
      await expect(verifyPluginCommandPolicies(policies, {}, roots)).resolves.toEqual([]);
      const malformedRegistrations = [
        null,
        [],
        {},
        { ...registrations[0], source: 'user' },
        { ...registrations[0], bundleName: 'other-plugin' },
        { ...registrations[0], packageName: '@other/plugin' },
        { ...registrations[0], path: 1 },
        { ...registrations[0], path: 'static-plugins\\other-plugin' },
        { ...registrations[0], sourceDigest: 'not-a-digest' },
      ];
      await expect(
        verifyPluginCommandPolicies(policies, malformedRegistrations, roots)
      ).resolves.toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('createProductCommandCapabilities', () => {
  const sourceDigest = 'a'.repeat(64);
  const policies = [
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      source: 'shipped' as const,
      grants: [{ tool: 'examplectl', args: ['project', 'list'], allowTrailingArgs: true }],
    },
  ];

  it('issues an opaque capability for an exact shipped plugin identity', () => {
    const result = createProductCommandCapabilities(
      [
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          path: 'static-plugins/example-plugin',
          source: 'shipped',
          type: 'shipped',
          sourceDigest,
        },
      ],
      policies,
      7
    );

    expect(result.capabilities).toEqual([
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        source: 'shipped',
        capability: expect.stringMatching(/^[a-f0-9]{64}$/),
        clusterRegistrationProviders: [],
      },
    ]);
    expect(result.capabilityRegistry.get(result.capabilities[0].capability)).toEqual({
      ...policies[0],
      webContentsId: 7,
    });
  });

  it('publishes configured provider IDs without exposing provider tool paths', () => {
    const providerPolicy = {
      ...policies[0],
      clusterRegistrationProviders: [
        {
          id: 'example',
          type: 'example',
          tools: { cli: 'examplectl' },
        },
      ],
    };
    const result = createProductCommandCapabilities(
      [
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          path: 'static-plugins/example-plugin',
          source: 'shipped',
          type: 'shipped',
          sourceDigest,
        },
      ],
      [providerPolicy],
      7
    );

    expect(result.capabilities[0]).toEqual({
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      source: 'shipped',
      capability: expect.any(String),
      clusterRegistrationProviders: ['example'],
    });
    expect(result.capabilities[0]).not.toHaveProperty('tools');
    expect(
      result.capabilityRegistry.get(result.capabilities[0].capability)?.clusterRegistrationProviders
    ).toEqual(providerPolicy.clusterRegistrationProviders);
  });

  it('grants shipped AI Assistant system commands only to its exact identity', () => {
    const aiPolicy = {
      bundleName: 'headlamp_ai-assistant',
      packageName: '@headlamp-k8s/ai-assistant',
      source: 'shipped' as const,
      grants: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
    };
    const result = createProductCommandCapabilities(
      [
        {
          bundleName: 'headlamp_ai-assistant',
          packageName: '@headlamp-k8s/ai-assistant',
          path: 'static-plugins/headlamp_ai-assistant',
          source: 'shipped',
          type: 'shipped',
          sourceDigest,
        },
        {
          bundleName: 'unrelated-plugin',
          packageName: '@example/unrelated',
          path: 'static-plugins/unrelated-plugin',
          source: 'shipped',
          type: 'shipped',
          sourceDigest,
        },
      ],
      [aiPolicy],
      7
    );

    expect(result.capabilities).toEqual([
      {
        bundleName: 'headlamp_ai-assistant',
        packageName: '@headlamp-k8s/ai-assistant',
        source: 'shipped',
        capability: expect.stringMatching(/^[a-f0-9]{64}$/),
        clusterRegistrationProviders: [],
      },
    ]);
    expect(result.capabilityRegistry.get(result.capabilities[0].capability)?.grants).toEqual([
      { tool: 'gh', args: ['auth'], allowTrailingArgs: true },
    ]);
  });

  it('issues a capability for an exact development plugin policy', () => {
    const developmentPolicy = {
      ...policies[0],
      bundleName: 'example-plugin-dev',
      source: 'development' as const,
    };
    const result = createProductCommandCapabilities(
      [
        {
          bundleName: 'example-plugin-dev',
          packageName: '@example/plugin',
          path: 'plugins/example-plugin-dev',
          source: 'development',
          type: 'development',
          sourceDigest,
        },
      ],
      [developmentPolicy],
      7
    );

    expect(result.capabilities).toHaveLength(1);
    expect(result.capabilityRegistry.get(result.capabilities[0].capability)).toEqual({
      ...developmentPolicy,
      webContentsId: 7,
    });
  });

  it('issues a development-source capability for a migrated user plugin', () => {
    const developmentPolicy = {
      ...policies[0],
      source: 'development' as const,
    };
    const result = createProductCommandCapabilities(
      [
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          path: 'plugins/example-plugin',
          source: 'development',
          type: 'user',
          sourceDigest,
        },
      ],
      [developmentPolicy],
      7
    );

    expect(result.capabilities).toHaveLength(1);
  });

  it.each([
    ['user source', { source: 'user' }],
    ['invalid type', { type: 'invalid' }],
    ['package spoof', { packageName: '@attacker/plugin' }],
    ['bundle path spoof', { path: 'user-plugins/example-plugin' }],
  ])('does not issue a capability for %s', (_name, override) => {
    const result = createProductCommandCapabilities(
      [
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          path: 'static-plugins/example-plugin',
          source: 'shipped',
          type: 'shipped',
          sourceDigest,
          ...override,
        },
      ],
      policies,
      7
    );

    expect(result.capabilities).toEqual([]);
    expect(result.capabilityRegistry.size).toBe(0);
  });

  it('denies an ambiguous duplicate identity', () => {
    const registration = {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      path: 'static-plugins/example-plugin',
      source: 'shipped',
      type: 'shipped',
      sourceDigest,
    };
    const result = createProductCommandCapabilities(
      [registration, registration, registration],
      policies,
      7
    );

    expect(result.capabilities).toEqual([]);
  });

  it('rejects oversized and structurally malformed registration lists', () => {
    const oversized = createProductCommandCapabilities(
      Array.from({ length: 257 }, () => ({})),
      policies,
      7
    );
    expect(oversized.capabilities).toEqual([]);

    const malformed = [
      null,
      [],
      {},
      { bundleName: 1 },
      { bundleName: 'example-plugin', packageName: 1 },
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 1,
      },
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 'static-plugins/example-plugin',
        sourceDigest: 1,
      },
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 'static-plugins/example-plugin',
        sourceDigest: 'invalid',
      },
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 'static-plugins/example-plugin',
        sourceDigest: sourceDigest,
        source: 'invalid',
      },
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 'static-plugins/example-plugin',
        sourceDigest: sourceDigest,
        source: 'shipped',
        type: 'invalid',
      },
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 'wrong/example-plugin',
        sourceDigest: sourceDigest,
        source: 'shipped',
        type: 'shipped',
      },
    ];
    expect(createProductCommandCapabilities(malformed, policies, 7).capabilities).toEqual([]);
  });
});

it('does not cache process environment changes as shell overrides', () => {
  expect(
    environmentOverrides(
      { PATH: '/opt/homebrew/bin:/usr/bin', HEADLAMP_CONFIG_ENABLE_HELM: 'true' },
      { PATH: '/usr/bin', HEADLAMP_CONFIG_ENABLE_HELM: 'true' }
    )
  ).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin' });
});

it('uses process.env as the default comparison environment', () => {
  expect(environmentOverrides(process.env)).toEqual({});
});

it('removes plugin-controlled directories from the system command PATH', () => {
  expect(
    systemCommandEnvironment(
      {
        PATH: ['/plugins/user/attacker/bin', '/usr/local/bin', '/plugins/shipped/tool/bin'].join(
          path.delimiter
        ),
      },
      {
        development: '/plugins/development',
        user: '/plugins/user',
        shipped: '/plugins/shipped',
      }
    )
  ).toEqual({ PATH: '/usr/local/bin' });
});

it('uses desktop defaults for system command environment filtering', () => {
  expect(systemCommandEnvironment({ PATH: '/usr/local/bin' })).toEqual({
    PATH: '/usr/local/bin',
  });
});

it('normalizes duplicate case-insensitive PATH keys before filtering', () => {
  expect(
    systemCommandEnvironment(
      {
        Path: '/windows/system32',
        PATH: ['/plugins/user/attacker/bin', '/usr/local/bin'].join(path.delimiter),
      },
      {
        development: '/plugins/development',
        user: '/plugins/user',
        shipped: '/plugins/shipped',
      }
    )
  ).toEqual({ PATH: '/usr/local/bin' });
});

it('preserves an explicitly empty system command PATH', () => {
  expect(
    systemCommandEnvironment(
      { PATH: '', HOME: '/home/test' },
      {
        development: '/plugins/development',
        user: '/plugins/user',
        shipped: '/plugins/shipped',
      }
    )
  ).toEqual({ PATH: '', HOME: '/home/test' });
});

describe('checkPermissionSecret', () => {
  const baseCommandData = {
    id: '1',
    command: 'minikube',
    args: [],
    options: {},
    permissionSecrets: {},
  };

  it('returns true when permission secret matches for minikube', () => {
    const permissionSecrets = { 'runCmd-minikube': 123 };
    const commandData = {
      ...baseCommandData,
      permissionSecrets: { 'runCmd-minikube': 123 },
    };
    expect(checkPermissionSecret(commandData, permissionSecrets)[0]).toBe(true);
  });

  it('returns false when permission secret is missing', () => {
    const permissionSecrets = {};
    const commandData = {
      ...baseCommandData,
      permissionSecrets: {},
    };
    expect(checkPermissionSecret(commandData, permissionSecrets)[0]).toBe(false);
  });

  it('returns false when permission secret does not match', () => {
    const permissionSecrets = { 'runCmd-minikube': 123 };
    const commandData = {
      ...baseCommandData,
      permissionSecrets: { 'runCmd-minikube': 456 },
    };
    expect(checkPermissionSecret(commandData, permissionSecrets)[0]).toBe(false);
  });

  it('returns true for scriptjs with correct permission secret', () => {
    const permissionSecrets = { 'runCmd-scriptjs-myscript.js': 42 };
    const commandData = {
      ...baseCommandData,
      command: 'scriptjs',
      args: ['myscript.js'],
      permissionSecrets: { 'runCmd-scriptjs-myscript.js': 42 },
    };
    expect(checkPermissionSecret(commandData, permissionSecrets)[0]).toBe(true);
  });

  it('returns false for scriptjs with missing permission secret', () => {
    const permissionSecrets = {};
    const commandData = {
      ...baseCommandData,
      command: 'scriptjs',
      args: ['myscript.js'],
      permissionSecrets: {},
    };
    expect(checkPermissionSecret(commandData, permissionSecrets)[0]).toBe(false);
  });

  it('returns false for scriptjs with mismatched permission secret', () => {
    const permissionSecrets = { 'runCmd-scriptjs-myscript.js': 42 };
    const commandData = {
      ...baseCommandData,
      command: 'scriptjs',
      args: ['myscript.js'],
      permissionSecrets: { 'runCmd-scriptjs-myscript.js': 99 },
    };
    expect(checkPermissionSecret(commandData, permissionSecrets)[0]).toBe(false);
  });

  // it works for windows paths in like plugins\minikube/myscript.js
  it('handles Windows paths in scriptjs command', () => {
    const permissionSecrets = { 'runCmd-scriptjs-plugins/minikube/myscript.js': 42 };
    const commandData = {
      ...baseCommandData,
      command: 'scriptjs',
      args: ['plugins\\minikube/myscript.js'],
      permissionSecrets: { 'runCmd-scriptjs-plugins/minikube/myscript.js': 42 },
    };
    expect(checkPermissionSecret(commandData, permissionSecrets)[0]).toBe(true);
  });
});

describe('checkCommandConsent', () => {
  const fakeMainWindow = { id: 1 } as any;

  afterEach(() => {
    vi.mocked(loadSettings).mockReturnValue({
      confirmedCommands: { 'minikube start': true, 'gh auth': true, 'az account': true },
    } as any);
    showMessageBoxSyncMock.mockClear();
    vi.mocked(saveSettings).mockClear();
  });

  it('blocks the command on the first run when the user denies it', () => {
    vi.mocked(loadSettings).mockReturnValue({ confirmedCommands: {} } as any);
    showMessageBoxSyncMock.mockReturnValue(1); // Deny

    expect(checkCommandConsent('minikube', ['delete'], fakeMainWindow)).toBe(false);
    expect(saveSettings).toHaveBeenCalledWith('/fake/settings.json', {
      confirmedCommands: { 'minikube delete': false },
    });
  });

  it('allows the command on the first run when the user allows it', () => {
    vi.mocked(loadSettings).mockReturnValue({ confirmedCommands: {} } as any);
    showMessageBoxSyncMock.mockReturnValue(0); // Allow

    expect(checkCommandConsent('minikube', ['delete'], fakeMainWindow)).toBe(true);
  });

  it('blocks the command without prompting once denial is saved', () => {
    vi.mocked(loadSettings).mockReturnValue({
      confirmedCommands: { 'minikube delete': false },
    } as any);

    expect(checkCommandConsent('minikube', ['delete'], fakeMainWindow)).toBe(false);
    expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
  });

  it('ignores malformed or unrelated product denial metadata', () => {
    const identity = {
      source: 'shipped' as const,
      packageName: '@example/plugin',
      bundleName: 'example-plugin',
    };
    const malformedDenials = [
      ['unrelated-key', false],
      ['run-command-consent:v2:{', false],
      [`run-command-consent:v2:${JSON.stringify({})}`, false],
      [`run-command-consent:v2:${JSON.stringify([null, 'gh', []])}`, false],
      [
        `run-command-consent:v2:${JSON.stringify([{ ...identity, source: 'user' }, 'gh', []])}`,
        false,
      ],
      [
        `run-command-consent:v2:${JSON.stringify([
          { ...identity, packageName: '@other/plugin' },
          'gh',
          [],
        ])}`,
        false,
      ],
      [
        `run-command-consent:v2:${JSON.stringify([
          { ...identity, bundleName: 'other-plugin' },
          'gh',
          [],
        ])}`,
        false,
      ],
      [`run-command-consent:v2:${JSON.stringify([identity, 'az', []])}`, false],
      [`run-command-consent:v2:${JSON.stringify([identity, 'gh', 'not-an-array'])}`, false],
      [`run-command-consent:v2:${JSON.stringify([identity, 'gh', [7]])}`, false],
      [`run-command-consent:v2:${JSON.stringify([identity, 'gh', ['auth']])}`, true],
    ] as Array<[string, boolean]>;
    vi.mocked(loadSettings).mockReturnValue({
      confirmedCommands: Object.fromEntries(malformedDenials),
    } as any);

    expect(checkCommandConsent('gh', ['status'], fakeMainWindow, identity, [], true)).toBe(true);
    expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
    expect(checkCommandConsent('gh', ['status'], fakeMainWindow, undefined, [], true)).toBe(true);
  });
});

describe('validateCommandData', () => {
  it('returns false if eventData is not an object', () => {
    expect(validateCommandData(null as any)[0]).toBe(false);
    expect(validateCommandData(undefined as any)[0]).toBe(false);
    expect(validateCommandData('string' as any)[0]).toBe(false);
  });

  it('returns false if id is missing, empty, or not a string', () => {
    expect(validateCommandData({ command: 'gh', args: [], options: {} })[0]).toBe(false);
    expect(validateCommandData({ id: '', command: 'gh', args: [], options: {} })[0]).toBe(false);
    expect(validateCommandData({ id: 1 as any, command: 'gh', args: [], options: {} })[0]).toBe(
      false
    );
  });

  it('returns false if command is missing or not a string', () => {
    expect(validateCommandData({ args: [], options: {}, permissionSecrets: {} })[0]).toBe(false);
    expect(
      validateCommandData({ command: 123 as any, args: [], options: {}, permissionSecrets: {} })[0]
    ).toBe(false);
    expect(
      validateCommandData({ command: '', args: [], options: {}, permissionSecrets: {} })[0]
    ).toBe(false);
  });

  it('returns false if args is not an array', () => {
    expect(
      validateCommandData({
        command: 'minikube',
        args: 'not-array' as any,
        options: {},
        permissionSecrets: {},
      })[0]
    ).toBe(false);
  });

  it('returns false if options is not an object', () => {
    expect(
      validateCommandData({
        command: 'minikube',
        args: [],
        options: null as any,
        permissionSecrets: {},
      })[0]
    ).toBe(false);
    expect(
      validateCommandData({
        command: 'minikube',
        args: [],
        options: 123 as any,
        permissionSecrets: {},
      })[0]
    ).toBe(false);
  });

  it('rejects spawn options when a command capability is provided', () => {
    const commandData = {
      id: 'test-id',
      command: 'examplectl',
      args: [],
      permissionSecrets: {},
      capability: 'a'.repeat(64),
    };

    expect(validateCommandData({ ...commandData, options: { cwd: '/tmp' } })[0]).toBe(false);
    expect(
      validateCommandData({
        ...commandData,
        options: Object.create(null) as Record<string, never>,
      })[0]
    ).toBe(false);
    expect(validateCommandData({ ...commandData, options: {} })[0]).toBe(true);
  });

  it('returns false if permissionSecrets is not an object', () => {
    expect(
      validateCommandData({
        command: 'minikube',
        args: [],
        options: {},
        permissionSecrets: null as any,
      })[0]
    ).toBe(false);
    expect(
      validateCommandData({
        command: 'minikube',
        args: [],
        options: {},
        permissionSecrets: 123 as any,
      })[0]
    ).toBe(false);
  });

  it('returns false if any permissionSecret value is not a number', () => {
    expect(
      validateCommandData({
        command: 'minikube',
        args: [],
        options: {},
        permissionSecrets: { foo: undefined as any },
      })[0]
    ).toBe(false);
  });

  it('returns false if command is not in validCommands', () => {
    expect(
      validateCommandData({
        command: 'invalidcmd',
        args: [],
        options: {},
        permissionSecrets: {},
      })[0]
    ).toBe(false);
  });

  it('returns true for valid minikube command', () => {
    expect(
      validateCommandData({
        id: 'test-id',
        command: 'minikube',
        args: [],
        options: {},
        permissionSecrets: { 'runCmd-minikube': 123 },
      })[0]
    ).toBe(true);
  });

  it('returns true for valid az command', () => {
    expect(
      validateCommandData({
        id: 'test-id',
        command: 'az',
        args: ['arg1'],
        options: {},
        permissionSecrets: {},
      })[0]
    ).toBe(true);
  });

  it('returns true for valid scriptjs command', () => {
    expect(
      validateCommandData({
        id: 'test-id',
        command: 'scriptjs',
        args: ['myscript.js'],
        options: {},
        permissionSecrets: { 'runCmd-scriptjs-myscript.js': 42 },
      })[0]
    ).toBe(true);
  });
});

describe('handleRunCommand', () => {
  let childEmitter: any;
  let fakeEvent: any;
  let sentMessages: Array<[string, ...unknown[]]>;

  const productConsentKey = (
    source: 'development' | 'user' | 'shipped',
    command: string,
    args: string[]
  ) =>
    `run-command-consent:v2:${JSON.stringify([
      { source, packageName: '@example/plugin', bundleName: 'example-plugin' },
      command,
      args,
    ])}`;

  beforeEach(() => {
    defaultPluginsDirMock.mockReturnValue('/plugins/default');
    defaultUserPluginsDirMock.mockReturnValue('/plugins/user');
    getShellEnvironmentMock.mockReset();
    getShellEnvironmentMock.mockResolvedValue(shellEnvironment);
    spawnMock.mockReset();
    preparePluginExecutableMock.mockReset();
    preparePluginExecutableMock.mockImplementation(
      async (_bundlePath: string, _executablePath: string, absoluteExecutablePath: string) => ({
        ok: true,
        executablePath: absoluteExecutablePath,
      })
    );
    removePreparedPluginExecutableMock.mockReset();
    preparePluginScriptMock.mockReset();
    preparePluginScriptMock.mockResolvedValue({
      ok: true,
      scriptPath: '/prepared/script.js',
    });
    removePreparedPluginScriptMock.mockReset();
    verifyPluginInstallationIntegrityMock.mockReset();
    verifyPluginInstallationIntegrityMock.mockReturnValue(true);
    childEmitter = new EventEmitter();
    childEmitter.stdout = new EventEmitter();
    childEmitter.stderr = new EventEmitter();
    spawnMock.mockReturnValue(childEmitter);
    sentMessages = [];
    fakeEvent = {
      sender: {
        send: vi.fn((...args: [string, ...unknown[]]) => sentMessages.push(args)),
      },
    } as any;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('runs gh with the login-shell environment and reports child errors', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fakeMainWindow = { id: 1 } as any;
    const permissionSecrets = { 'runCmd-gh': 99 };

    const eventData = {
      id: 'test-id',
      command: 'gh',
      args: ['auth', 'token'],
      options: {},
      permissionSecrets: { 'runCmd-gh': 99 },
    };

    await handleRunCommand(fakeEvent, eventData, fakeMainWindow, permissionSecrets);

    expect(spawnMock).toHaveBeenCalledWith(
      'gh',
      ['auth', 'token'],
      expect.objectContaining({ env: shellEnvironment })
    );

    const err = Object.assign(new Error('spawn error with /private/user/path'), { code: 'EACCES' });
    childEmitter.emit('error', err);

    expect(sentMessages).toContainEqual([
      'command-stderr',
      'test-id',
      'spawn error with /private/user/path',
    ]);
    expect(sentMessages).toContainEqual(['command-exit', 'test-id', -1]);
    expect(consoleError).toHaveBeenCalledWith('Command process error', {
      tool: 'gh',
      reason: 'EACCES',
    });

    childEmitter.emit('close', null);
    expect(sentMessages.filter(([channel]) => channel === 'command-exit')).toHaveLength(1);
    consoleError.mockRestore();
  });

  it('removes plugin directories from legacy command PATH lookup', async () => {
    getShellEnvironmentMock.mockResolvedValueOnce({
      PATH: ['/plugins/user/attacker/bin', '/usr/local/bin', '/plugins/default/tool/bin'].join(
        path.delimiter
      ),
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'legacy-command-id',
        command: 'gh',
        args: ['auth', 'token'],
        options: {},
        permissionSecrets: { 'runCmd-gh': 99 },
      },
      { id: 1 } as any,
      { 'runCmd-gh': 99 },
      new Map(),
      undefined,
      {
        development: '/plugins/default',
        user: '/plugins/user',
        shipped: '/plugins/shipped',
      }
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'gh',
      ['auth', 'token'],
      expect.objectContaining({ env: { PATH: '/usr/local/bin' } })
    );
  });

  it.each([
    ['filtered empty', { PATH: '/plugins/user/attacker/bin' }],
    ['missing', { HOME: '/home/test' }],
  ])('rejects a bare legacy command with %s PATH', async (_name, environment) => {
    getShellEnvironmentMock.mockResolvedValueOnce(environment);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await handleRunCommand(
      fakeEvent,
      {
        id: 'empty-path',
        command: 'gh',
        args: ['auth', 'token'],
        options: { cwd: '/plugins/user/attacker' },
        permissionSecrets: { 'runCmd-gh': 99 },
      },
      { id: 1 } as BrowserWindow,
      { 'runCmd-gh': 99 }
    );
    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toContainEqual([
      'command-stderr',
      'empty-path',
      'The command executable search path is missing or empty.',
    ]);
    expect(sentMessages).toContainEqual(['command-exit', 'empty-path', -1]);
    consoleError.mockRestore();
  });

  it('reports exit only after stdout and stderr close', async () => {
    const eventData = {
      id: 'test-id',
      command: 'gh',
      args: ['auth', 'token'],
      options: {},
      permissionSecrets: { 'runCmd-gh': 99 },
    };

    await handleRunCommand(fakeEvent, eventData, { id: 1 } as any, { 'runCmd-gh': 99 });

    childEmitter.emit('exit', 0);
    childEmitter.stdout.emit('data', 'final output');
    childEmitter.stderr.emit('data', 'final warning');

    expect(sentMessages).toEqual([
      ['command-stdout', 'test-id', 'final output'],
      ['command-stderr', 'test-id', 'final warning'],
    ]);

    childEmitter.emit('close', 0);
    expect(sentMessages.at(-1)).toEqual(['command-exit', 'test-id', 0]);
  });

  // Electron shows a blocking error dialog for uncaught exceptions, so a command
  // finishing while the app quits would otherwise keep the app open.
  it('ignores command events after the requesting window closes', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let closed = false;
    fakeEvent.sender.isDestroyed = () => closed;
    fakeEvent.sender.send.mockImplementation((...message: [string, ...unknown[]]) => {
      if (closed) {
        throw new TypeError('Object has been destroyed');
      }
      sentMessages.push(message);
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'test-id',
        command: 'gh',
        args: ['auth', 'token'],
        options: {},
        permissionSecrets: { 'runCmd-gh': 99 },
      },
      { id: 1 } as any,
      { 'runCmd-gh': 99 }
    );

    childEmitter.stdout.emit('data', 'output');
    closed = true;
    expect(() => {
      childEmitter.stdout.emit('data', 'late output');
      childEmitter.stderr.emit('data', 'late warning');
      childEmitter.emit('error', new Error('late error'));
      childEmitter.emit('close', 0);
    }).not.toThrow();
    expect(sentMessages).toEqual([['command-stdout', 'test-id', 'output']]);
    consoleError.mockRestore();
  });

  it('does not start a command whose window closes while it is prepared', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let closed = false;
    getShellEnvironmentMock.mockImplementationOnce(async () => {
      closed = true;
      return shellEnvironment;
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'test-id',
        command: 'gh',
        args: ['auth', 'token'],
        options: {},
        permissionSecrets: { 'runCmd-gh': 99 },
      },
      { isDestroyed: () => closed } as any,
      { 'runCmd-gh': 99 }
    );

    expect(spawnMock).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it.each([
    ['missing window', { id: 'test-id' }, null, { 'runCmd-gh': 99 }, -1],
    [
      'invalid command data',
      { id: 'test-id', command: 'invalid', args: [], options: {}, permissionSecrets: {} },
      { id: 1 },
      {},
      -1,
    ],
    [
      'invalid permission secret',
      {
        id: 'test-id',
        command: 'gh',
        args: ['auth', 'token'],
        options: {},
        permissionSecrets: { 'runCmd-gh': 1 },
      },
      { id: 1 },
      { 'runCmd-gh': 99 },
      -2,
    ],
  ])('reports a rejected exit for %s', async (_name, data, window, secrets, exitCode) => {
    await handleRunCommand(fakeEvent, data as any, window as any, secrets);

    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'test-id', exitCode]]);
  });

  it('reports a rejected exit when command consent was denied previously', async () => {
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: { 'gh auth': false } });
    const eventData = {
      id: 'test-id',
      command: 'gh',
      args: ['auth', 'token'],
      options: {},
      permissionSecrets: { 'runCmd-gh': 99 },
    };

    await handleRunCommand(fakeEvent, eventData, { id: 1 } as any, { 'runCmd-gh': 99 });

    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'test-id', -3]]);
  });

  it('reports synchronous spawn errors without rejecting', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    spawnMock.mockImplementation(() => {
      throw Object.assign(new Error('spawn failed with /private/user/path'), { code: 'ENOENT' });
    });
    const eventData = {
      id: 'test-id',
      command: 'gh',
      args: ['auth', 'token'],
      options: {},
      permissionSecrets: { 'runCmd-gh': 99 },
    };

    await expect(
      handleRunCommand(fakeEvent, eventData, { id: 1 } as any, { 'runCmd-gh': 99 })
    ).resolves.toBeUndefined();

    expect(sentMessages).toContainEqual([
      'command-stderr',
      'test-id',
      'spawn failed with /private/user/path',
    ]);
    expect(sentMessages).toContainEqual(['command-exit', 'test-id', -1]);
    expect(consoleError).toHaveBeenCalledWith('Failed to spawn command', {
      tool: 'gh',
      reason: 'ENOENT',
    });
    consoleError.mockRestore();
  });

  it('rejects commands when the app-owned command environment is unavailable', async () => {
    getShellEnvironmentMock.mockRejectedValue(new Error('App-owned command environment failed'));
    const eventData = {
      id: 'test-id',
      command: 'gh',
      args: ['auth', 'token'],
      options: {},
      permissionSecrets: { 'runCmd-gh': 99 },
    };

    await expect(
      handleRunCommand(fakeEvent, eventData, { id: 1 } as any, { 'runCmd-gh': 99 })
    ).resolves.toBeUndefined();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toContainEqual(['command-exit', 'test-id', -1]);
  });

  it('hides the console window of the spawned command', async () => {
    const eventData = {
      id: 'test-id',
      command: 'gh',
      args: ['auth', 'token'],
      options: {},
      permissionSecrets: { 'runCmd-gh': 99 },
    };

    await expect(
      handleRunCommand(fakeEvent, eventData, { id: 1 } as any, { 'runCmd-gh': 99 })
    ).resolves.toBeUndefined();
    expect(spawnMock).toHaveBeenCalledWith(
      'gh',
      ['auth', 'token'],
      expect.objectContaining({ windowsHide: true })
    );
  });

  it('runs plugin scripts with the Electron executable', async () => {
    const { loadSettings } = await import('./settings');
    const originalResourcesPath = process.resourcesPath;
    // @ts-ignore Electron defines this at runtime.
    process.resourcesPath = '/resources';
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: { 'scriptjs missing-plugin/script.js': true },
    });
    const eventData = {
      id: 'script-id',
      command: 'scriptjs',
      args: ['missing-plugin/script.js', '--flag'],
      options: {},
      permissionSecrets: { 'runCmd-scriptjs-missing-plugin/script.js': 99 },
    };

    try {
      await handleRunCommand(fakeEvent, eventData, { id: 1 } as any, {
        'runCmd-scriptjs-missing-plugin/script.js': 99,
      });

      expect(spawnMock).toHaveBeenCalledWith(
        process.execPath,
        [path.join('/plugins/default', 'missing-plugin/script.js'), '--flag'],
        expect.objectContaining({
          env: expect.objectContaining({ HEADLAMP_RUN_SCRIPT: 'true' }),
        })
      );
    } finally {
      // @ts-ignore Electron defines this at runtime.
      process.resourcesPath = originalResourcesPath;
    }
  });

  it('enforces a product grant before spawning with no shell', async () => {
    const capability = 'a'.repeat(64);
    const registry = new Map([
      [
        capability,
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          source: 'shipped' as const,
          grants: [{ tool: 'examplectl', args: ['project', 'list'], allowTrailingArgs: true }],
          webContentsId: 7,
        },
      ],
    ]);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('shipped', 'examplectl', ['project', 'list'])]: true,
      },
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'capability-id',
        command: 'examplectl',
        args: ['project', 'list', '--all'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      registry
    );

    expect(spawnMock).toHaveBeenCalledWith(
      'examplectl',
      ['project', 'list', '--all'],
      expect.objectContaining({ shell: false })
    );
  });

  it('revalidates a capability after verifying plugin executable integrity', async () => {
    const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-bin-'));
    const bundleRoot = path.join(userRoot, 'example-plugin');
    const executable = path.join(bundleRoot, 'bin', 'examplectl');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, '');
    let resolveIntegrity!: (result: { ok: true; executablePath: string }) => void;
    let markVerificationStarted!: () => void;
    const verificationStarted = new Promise<void>(resolve => {
      markVerificationStarted = resolve;
    });
    preparePluginExecutableMock.mockImplementationOnce(() => {
      markVerificationStarted();
      return new Promise(resolve => {
        resolveIntegrity = resolve;
      });
    });
    const capability = 'a'.repeat(64);
    const registration = {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      source: 'user' as const,
      artifactHub: {
        repository: 'example-repository',
        package: 'example-plugin',
        packageId: '123e4567-e89b-42d3-a456-426614174000',
        repositoryId: '123e4567-e89b-42d3-a456-426614174001',
      },
      grants: [
        {
          tool: 'examplectl',
          executable: { source: 'plugin' as const, path: 'bin/examplectl' },
          args: ['project', 'list'],
        },
      ],
      webContentsId: 7,
    };
    const registry = new Map([[capability, registration]]);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('user', 'examplectl', ['project', 'list'])]: true,
      },
    });

    try {
      const commandPromise = handleRunCommand(
        fakeEvent,
        {
          id: 'plugin-bin-id',
          command: 'examplectl',
          args: ['project', 'list'],
          options: {},
          permissionSecrets: {},
          capability,
        },
        { id: 1 } as any,
        {},
        registry,
        undefined,
        { development: '/plugins/development', user: userRoot, shipped: '/plugins/shipped' }
      );
      await verificationStarted;
      expect(preparePluginExecutableMock).toHaveBeenCalledWith(
        fs.realpathSync(bundleRoot),
        'bin/examplectl',
        fs.realpathSync(executable),
        undefined,
        registration.artifactHub
      );
      registry.clear();
      resolveIntegrity({ ok: true, executablePath: '/prepared/run/examplectl' });
      await commandPromise;

      expect(spawnMock).not.toHaveBeenCalled();
      expect(removePreparedPluginExecutableMock).toHaveBeenCalledWith('/prepared/run/examplectl');
      expect(sentMessages).toEqual([['command-exit', 'plugin-bin-id', -2]]);
    } finally {
      fs.rmSync(userRoot, { recursive: true, force: true });
    }
  });

  it('rejects a plugin executable without a valid installation receipt', async () => {
    const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-bin-'));
    const executable = path.join(userRoot, 'example-plugin', 'bin', 'examplectl');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, 'replaced');
    preparePluginExecutableMock.mockResolvedValueOnce({
      ok: false,
      reason: 'digest-mismatch',
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('user', 'examplectl', ['project', 'list'])]: true,
      },
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'plugin-bin-id',
        command: 'examplectl',
        args: ['project', 'list'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'user' as const,
            artifactHub: {
              repository: 'example-repository',
              package: 'example-plugin',
              packageId: '123e4567-e89b-42d3-a456-426614174000',
              repositoryId: '123e4567-e89b-42d3-a456-426614174001',
            },
            grants: [
              {
                tool: 'examplectl',
                executable: { source: 'plugin', path: 'bin/examplectl' },
                args: ['project', 'list'],
              },
            ],
            webContentsId: 7,
          },
        ],
      ]),
      undefined,
      { development: '/plugins/development', user: userRoot, shipped: '/plugins/shipped' }
    );

    expect(spawnMock).not.toHaveBeenCalled();
    expect(fakeEvent.sender.send).toHaveBeenCalledWith('command-exit', 'plugin-bin-id', -2);
    expect(consoleError).toHaveBeenCalledWith('Plugin executable unavailable', {
      tool: 'examplectl',
      reason: 'digest-mismatch',
      packageName: '@example/plugin',
      bundleName: 'example-plugin',
      source: 'user',
    });
    consoleError.mockRestore();
    fs.rmSync(userRoot, { recursive: true, force: true });
  });

  it('guides users to reinstall when executable integrity metadata is missing', async () => {
    const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-bin-'));
    const executable = path.join(userRoot, 'example-plugin', 'bin', 'examplectl');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, 'legacy');
    preparePluginExecutableMock.mockResolvedValueOnce({
      ok: false,
      reason: 'missing-receipt',
    });
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('user', 'examplectl', ['project', 'list'])]: true,
      },
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'legacy-bin-id',
        command: 'examplectl',
        args: ['project', 'list'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'user' as const,
            grants: [
              {
                tool: 'examplectl',
                executable: { source: 'plugin', path: 'bin/examplectl' },
                args: ['project', 'list'],
              },
            ],
            webContentsId: 7,
          },
        ],
      ]),
      undefined,
      { development: '/plugins/development', user: userRoot, shipped: '/plugins/shipped' }
    );

    expect(spawnMock).not.toHaveBeenCalled();
    expect(fakeEvent.sender.send).toHaveBeenCalledWith(
      'command-stderr',
      'legacy-bin-id',
      'Plugin executable integrity metadata is missing. Update or reinstall the plugin.'
    );
    expect(preparePluginExecutableMock).not.toHaveBeenCalled();
    expect(fakeEvent.sender.send).toHaveBeenCalledWith('command-exit', 'legacy-bin-id', -2);
    fs.rmSync(userRoot, { recursive: true, force: true });
  });

  it.each([{}, { PATH: '' }])(
    'runs a confined development executable with an unavailable PATH (%j)',
    async environment => {
      const developmentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-bin-'));
      const executable = path.join(developmentRoot, 'minikube', 'bin', 'minikube');
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, 'development');
      const capability = 'a'.repeat(64);
      fakeEvent.sender.id = 7;
      getShellEnvironmentMock.mockResolvedValueOnce(environment);
      try {
        await handleRunCommand(
          fakeEvent,
          {
            id: 'development-bin-id',
            command: 'minikube',
            args: ['start'],
            options: {},
            permissionSecrets: {},
            capability,
          },
          { id: 1 } as any,
          {},
          new Map([
            [
              capability,
              {
                bundleName: 'minikube',
                packageName: '@headlamp-k8s/minikube',
                source: 'development' as const,
                grants: [
                  {
                    tool: 'minikube',
                    executable: { source: 'plugin', path: 'bin/minikube' },
                    args: ['start'],
                  },
                ],
                webContentsId: 7,
              },
            ],
          ]),
          undefined,
          {
            development: developmentRoot,
            user: '/plugins/user',
            shipped: '/plugins/shipped',
          }
        );

        expect(spawnMock).toHaveBeenCalledWith(
          fs.realpathSync(executable),
          ['start'],
          expect.objectContaining({ shell: false })
        );
        expect(preparePluginExecutableMock).not.toHaveBeenCalled();

        await handleRunCommand(
          fakeEvent,
          {
            id: 'packaged-bin-id',
            command: 'minikube',
            args: ['start'],
            options: {},
            permissionSecrets: {},
            capability,
          },
          { id: 1 } as any,
          {},
          new Map([
            [
              capability,
              {
                bundleName: 'minikube',
                packageName: '@headlamp-k8s/minikube',
                source: 'development' as const,
                grants: [
                  {
                    tool: 'minikube',
                    executable: { source: 'plugin', path: 'bin/minikube' },
                    args: ['start'],
                  },
                ],
                webContentsId: 7,
              },
            ],
          ]),
          undefined,
          {
            development: developmentRoot,
            user: '/plugins/user',
            shipped: '/plugins/shipped',
          }
        );
        expect(preparePluginExecutableMock).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(developmentRoot, { recursive: true, force: true });
      }
    }
  );

  it('resolves a product script from its authorized plugin inventory', async () => {
    const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-script-'));
    const bundleRoot = path.join(userRoot, 'example-plugin');
    fs.mkdirSync(bundleRoot);
    fs.writeFileSync(path.join(bundleRoot, 'script.js'), '');
    defaultUserPluginsDirMock.mockReturnValue(userRoot);
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('user', 'scriptjs', ['example-plugin/script.js'])]: true,
      },
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'script-capability-id',
        command: 'scriptjs',
        args: ['example-plugin/script.js'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'user' as const,
            artifactHub: {
              repository: 'headlamp-plugins',
              package: 'headlamp_minikube',
              packageId: 'fbc182b5-eb90-42b7-ace8-62a7576abafd',
              repositoryId: '767e1f40-ee09-401b-b8d4-930740da5a8a',
            },
            grants: [{ tool: 'scriptjs', args: ['example-plugin/script.js'] }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(spawnMock).toHaveBeenCalledWith(
      process.execPath,
      ['/prepared/script.js'],
      expect.objectContaining({ shell: false })
    );
    expect(preparePluginScriptMock).toHaveBeenCalledWith(
      fs.realpathSync(bundleRoot),
      'script.js',
      expect.objectContaining({
        packageId: 'fbc182b5-eb90-42b7-ace8-62a7576abafd',
        repositoryId: '767e1f40-ee09-401b-b8d4-930740da5a8a',
      })
    );
    childEmitter.emit('close', 0);
    expect(removePreparedPluginScriptMock).toHaveBeenCalledWith('/prepared/script.js');
    fs.rmSync(userRoot, { recursive: true, force: true });
  });

  it('rejects a product script outside its authorized plugin bundle', async () => {
    const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-script-'));
    fs.mkdirSync(path.join(userRoot, 'example-plugin'));
    fs.mkdirSync(path.join(userRoot, 'shadow-plugin'));
    fs.writeFileSync(path.join(userRoot, 'shadow-plugin', 'script.js'), '');
    defaultUserPluginsDirMock.mockReturnValue(userRoot);
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('user', 'scriptjs', ['shadow-plugin/script.js'])]: true,
      },
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'script-capability-id',
        command: 'scriptjs',
        args: ['shadow-plugin/script.js'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'user' as const,
            grants: [{ tool: 'scriptjs', args: ['shadow-plugin/script.js'] }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'script-capability-id', -2]]);
    fs.rmSync(userRoot, { recursive: true, force: true });
  });

  it('rejects a product script when its bundle is replaced by a symlink', async () => {
    const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-script-'));
    const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-external-'));
    fs.writeFileSync(path.join(externalRoot, 'script.js'), '');
    fs.symlinkSync(
      externalRoot,
      path.join(userRoot, 'example-plugin'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    defaultUserPluginsDirMock.mockReturnValue(userRoot);
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('user', 'scriptjs', ['example-plugin/script.js'])]: true,
      },
    });

    await handleRunCommand(
      fakeEvent,
      {
        id: 'script-capability-id',
        command: 'scriptjs',
        args: ['example-plugin/script.js'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'user' as const,
            grants: [{ tool: 'scriptjs', args: ['example-plugin/script.js'] }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'script-capability-id', -2]]);
    fs.rmSync(userRoot, { recursive: true, force: true });
    fs.rmSync(externalRoot, { recursive: true, force: true });
  });

  it.each([
    {
      source: 'shipped',
      denied: false,
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    {
      source: 'development',
      denied: false,
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    { source: 'shipped', denied: true, authorized: true, approved: true, prompt: false, exit: -3 },
    {
      source: 'shipped',
      denied: 'legacy',
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    {
      source: 'shipped',
      denied: 'v1',
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    {
      source: 'shipped',
      denied: 'display',
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    {
      source: 'development',
      denied: 'legacy',
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    {
      source: 'development',
      denied: 'v1',
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    {
      source: 'development',
      denied: 'display',
      authorized: true,
      approved: true,
      prompt: false,
      exit: undefined,
    },
    {
      source: 'shipped',
      denied: false,
      authorized: false,
      approved: true,
      prompt: false,
      exit: -2,
    },
    { source: 'shipped', denied: false, authorized: true, approved: false, prompt: true, exit: -3 },
    {
      source: 'development',
      denied: false,
      authorized: true,
      approved: false,
      prompt: true,
      exit: -3,
    },
    { source: 'user', denied: false, authorized: true, approved: true, prompt: true, exit: -3 },
  ] as const)(
    'limits command-list approval ($source, denied=$denied, authorized=$authorized, approved=$approved)',
    async ({ source, denied, authorized, approved, prompt, exit }) => {
      const capability = 'a'.repeat(64);
      fakeEvent.sender.id = 7;
      showMessageBoxSyncMock.mockClear();
      if (prompt) showMessageBoxSyncMock.mockReturnValueOnce(1);
      const { loadSettings, saveSettings } = await import('./settings');
      if (authorized) {
        const denialKey =
          denied === 'legacy'
            ? 'examplectl project'
            : denied === 'v1'
            ? `run-command-consent:v1:${JSON.stringify([
                '@example/plugin@example-plugin',
                'examplectl',
                ['project'],
              ])}`
            : denied === 'display'
            ? '@example/plugin@example-plugin: examplectl project'
            : productConsentKey(source, 'examplectl', ['project']);
        vi.mocked(loadSettings).mockReturnValueOnce({
          confirmedCommands: denied ? { [denialKey]: false } : {},
        });
      }
      vi.mocked(saveSettings).mockClear();

      await handleRunCommand(
        fakeEvent,
        {
          id: 'preapproved-id',
          command: 'examplectl',
          args: [authorized ? 'project' : 'admin', approved ? 'list' : 'delete'],
          options: {},
          permissionSecrets: {},
          capability,
        },
        { id: 1 } as any,
        {},
        new Map([
          [
            capability,
            {
              bundleName: 'example-plugin',
              packageName: '@example/plugin',
              source,
              approvedCommands: [{ tool: 'examplectl', args: ['project', 'list'] }],
              grants: [{ tool: 'examplectl', args: ['project'], allowTrailingArgs: true }],
              webContentsId: 7,
            },
          ],
        ])
      );

      expect(showMessageBoxSyncMock).toHaveBeenCalledTimes(prompt ? 1 : 0);
      if (exit === undefined) {
        expect(spawnMock).toHaveBeenCalledOnce();
        expect(saveSettings).not.toHaveBeenCalled();
        childEmitter.emit('close', 0);
      } else {
        expect(spawnMock).not.toHaveBeenCalled();
        expect(sentMessages).toEqual([['command-exit', 'preapproved-id', exit]]);
      }
    }
  );

  it.each(['legacy', 'v1', 'display'] as const)(
    'honors an applicable %s denial over a product approval',
    async denied => {
      const capability = 'a'.repeat(64);
      fakeEvent.sender.id = 7;
      showMessageBoxSyncMock.mockClear();
      const pluginLabel = '@headlamp-k8s/ai-assistant@headlamp_ai-assistant';
      const denialKey =
        denied === 'legacy'
          ? 'gh auth'
          : denied === 'v1'
          ? `run-command-consent:v1:${JSON.stringify([pluginLabel, 'gh', ['auth']])}`
          : `${pluginLabel}: gh auth`;
      const { loadSettings, saveSettings } = await import('./settings');
      vi.mocked(loadSettings).mockReturnValueOnce({
        confirmedCommands: { [denialKey]: false },
      });
      vi.mocked(saveSettings).mockClear();

      await handleRunCommand(
        fakeEvent,
        {
          id: 'applicable-denial-id',
          command: 'gh',
          args: ['auth', 'status'],
          options: {},
          permissionSecrets: {},
          capability,
        },
        { id: 1 } as any,
        {},
        new Map([
          [
            capability,
            {
              bundleName: 'headlamp_ai-assistant',
              packageName: '@headlamp-k8s/ai-assistant',
              source: 'development',
              approvedCommands: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
              grants: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
              webContentsId: 7,
            },
          ],
        ])
      );

      expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
      expect(saveSettings).not.toHaveBeenCalled();
      expect(sentMessages).toEqual([['command-exit', 'applicable-denial-id', -3]]);
    }
  );

  it('honors a matching v2 denial after the product broadens its reviewed prefix', async () => {
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    showMessageBoxSyncMock.mockClear();
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('shipped', 'examplectl', ['project', 'list'])]: false,
      },
    });
    vi.mocked(saveSettings).mockClear();

    await handleRunCommand(
      fakeEvent,
      {
        id: 'updated-policy-denial-id',
        command: 'examplectl',
        args: ['project', 'list'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'shipped',
            approvedCommands: [{ tool: 'examplectl', args: ['project'], allowTrailingArgs: true }],
            grants: [{ tool: 'examplectl', args: ['project'], allowTrailingArgs: true }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(saveSettings).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'updated-policy-denial-id', -3]]);
  });

  it.each(['legacy', 'v1', 'display'] as const)(
    'prefers a newer v2 denial over an older %s approval',
    async approved => {
      const capability = 'a'.repeat(64);
      fakeEvent.sender.id = 7;
      showMessageBoxSyncMock.mockClear();
      const identity = {
        source: 'development',
        packageName: '@headlamp-k8s/ai-assistant',
        bundleName: 'headlamp_ai-assistant',
      } as const;
      const pluginLabel = `${identity.packageName}@${identity.bundleName}`;
      const legacyApprovalKey =
        approved === 'legacy'
          ? 'gh auth'
          : approved === 'v1'
          ? `run-command-consent:v1:${JSON.stringify([pluginLabel, 'gh', ['auth']])}`
          : `${pluginLabel}: gh auth`;
      const previousV2Key = `run-command-consent:v2:${JSON.stringify([
        identity,
        'gh',
        ['auth', 'status'],
      ])}`;
      const { loadSettings, saveSettings } = await import('./settings');
      vi.mocked(loadSettings).mockReturnValueOnce({
        confirmedCommands: {
          [legacyApprovalKey]: true,
          [previousV2Key]: false,
        },
      });
      vi.mocked(saveSettings).mockClear();

      await handleRunCommand(
        fakeEvent,
        {
          id: 'newer-v2-denial-id',
          command: 'gh',
          args: ['auth', 'status'],
          options: {},
          permissionSecrets: {},
          capability,
        },
        { id: 1 } as any,
        {},
        new Map([
          [
            capability,
            {
              ...identity,
              approvedCommands: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
              grants: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
              webContentsId: 7,
            },
          ],
        ])
      );

      expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
      expect(saveSettings).not.toHaveBeenCalled();
      expect(sentMessages).toEqual([['command-exit', 'newer-v2-denial-id', -3]]);
    }
  );

  it('runs an authorized no-argument product approval without prompting', async () => {
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    showMessageBoxSyncMock.mockClear();
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: {} });
    vi.mocked(saveSettings).mockClear();

    await handleRunCommand(
      fakeEvent,
      {
        id: 'no-argument-approval-id',
        command: 'examplectl',
        args: [],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'shipped',
            approvedCommands: [{ tool: 'examplectl', args: [] }],
            grants: [{ tool: 'examplectl', args: [] }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledOnce();
    expect(saveSettings).not.toHaveBeenCalled();
    childEmitter.emit('close', 0);
  });

  it('stores product consent with an unambiguous argument-vector key', async () => {
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    showMessageBoxSyncMock.mockReturnValueOnce(0);
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: {} });
    vi.mocked(saveSettings).mockClear();

    await handleRunCommand(
      fakeEvent,
      {
        id: 'capability-id',
        command: 'examplectl',
        args: ['a b'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'shipped' as const,
            grants: [{ tool: 'examplectl', args: ['a b'] }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(saveSettings).toHaveBeenCalledWith(
      '/fake/settings.json',
      expect.objectContaining({
        confirmedCommands: {
          [productConsentKey('shipped', 'examplectl', ['a b'])]: true,
        },
      })
    );
    expect(showMessageBoxSyncMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ detail: '@example/plugin@example-plugin: examplectl a b' })
    );
  });

  it('honors legacy consent for a historically authorized plugin identity', async () => {
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: { 'gh auth': false } });
    showMessageBoxSyncMock.mockClear();

    await handleRunCommand(
      fakeEvent,
      {
        id: 'legacy-consent-id',
        command: 'gh',
        args: ['auth', 'status'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'headlamp_ai-assistant',
            packageName: '@headlamp-k8s/ai-assistant',
            source: 'development' as const,
            grants: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(showMessageBoxSyncMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'legacy-consent-id', -3]]);
  });

  it('does not reuse source-less consent for a command outside the plugin history', async () => {
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: { 'gh auth': false } });
    showMessageBoxSyncMock.mockReturnValueOnce(0);

    await handleRunCommand(
      fakeEvent,
      {
        id: 'cross-plugin-consent-id',
        command: 'gh',
        args: ['auth', 'status'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'headlamp_minikube',
            packageName: '@headlamp-k8s/minikube',
            source: 'development' as const,
            grants: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(showMessageBoxSyncMock).toHaveBeenCalledOnce();
    expect(spawnMock).toHaveBeenCalledOnce();
  });

  it('does not reuse source-less legacy consent for another development plugin', async () => {
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: { 'gh auth': false } });
    showMessageBoxSyncMock.mockClear();
    showMessageBoxSyncMock.mockReturnValueOnce(0);

    await handleRunCommand(
      fakeEvent,
      {
        id: 'source-consent-id',
        command: 'gh',
        args: ['auth', 'status'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'development' as const,
            grants: [{ tool: 'gh', args: ['auth'], allowTrailingArgs: true }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(showMessageBoxSyncMock).toHaveBeenCalledOnce();
    expect(spawnMock).toHaveBeenCalledOnce();
  });

  it('revalidates a capability after resolving the shell environment', async () => {
    let resolveEnvironment!: (environment: NodeJS.ProcessEnv) => void;
    getShellEnvironmentMock.mockReturnValueOnce(
      new Promise(resolve => {
        resolveEnvironment = resolve;
      })
    );
    const capability = 'a'.repeat(64);
    const registration = {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      source: 'shipped' as const,
      grants: [{ tool: 'examplectl', args: ['project', 'list'] }],
      webContentsId: 7,
    };
    const registry = new Map([[capability, registration]]);
    fakeEvent.sender.id = 7;
    const { loadSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [productConsentKey('shipped', 'examplectl', ['project', 'list'])]: true,
      },
    });

    const commandPromise = handleRunCommand(
      fakeEvent,
      {
        id: 'capability-id',
        command: 'examplectl',
        args: ['project', 'list'],
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      registry
    );
    await Promise.resolve();
    registry.clear();
    resolveEnvironment(shellEnvironment);
    await commandPromise;

    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'capability-id', -2]]);
  });

  it.each([
    ['different arguments', 7, ['project', 'delete']],
    ['different renderer', 8, ['project', 'list']],
  ])('rejects a capability used with %s', async (_name, senderId, args) => {
    const capability = 'a'.repeat(64);
    fakeEvent.sender.id = senderId;
    await handleRunCommand(
      fakeEvent,
      {
        id: 'capability-id',
        command: 'examplectl',
        args,
        options: {},
        permissionSecrets: {},
        capability,
      },
      { id: 1 } as any,
      {},
      new Map([
        [
          capability,
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'shipped' as const,
            grants: [{ tool: 'examplectl', args: ['project', 'list'] }],
            webContentsId: 7,
          },
        ],
      ])
    );

    expect(spawnMock).not.toHaveBeenCalled();
    expect(sentMessages).toEqual([['command-exit', 'capability-id', -2]]);
  });

  it('initializes consent settings for a new command', async () => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({});
    vi.mocked(saveSettings).mockClear();
    showMessageBoxSyncMock.mockReturnValueOnce(0);
    const eventData = {
      id: 'consent-id',
      command: 'minikube',
      args: [],
      options: {},
      permissionSecrets: { 'runCmd-minikube': 99 },
    };

    await handleRunCommand(fakeEvent, eventData, { id: 1 } as any, {
      'runCmd-minikube': 99,
    });

    expect(saveSettings).toHaveBeenCalledWith(
      '/fake/settings.json',
      expect.objectContaining({ confirmedCommands: { minikube: true } })
    );
    expect(spawnMock).toHaveBeenCalled();
  });
});

describe('runScript', () => {
  const originalArgv = process.argv;
  const originalExit = process.exit;
  const originalConsoleError = console.error;
  const originalResourcesPath = process.resourcesPath;

  let exitMock: Mock;
  let consoleErrorMock: Mock;
  // Real files: vitest 4 can't mock dynamic imports of paths that don't exist.
  let tmpRoot: string;
  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'runscript-'));
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.resetModules();
    defaultPluginsDirMock.mockReturnValue(path.join(tmpRoot, 'plugins/default'));
    defaultUserPluginsDirMock.mockReturnValue(path.join(tmpRoot, 'plugins/user'));
    pluginManagementPaths.prepared = path.join(tmpRoot, 'plugins/prepared');
    // @ts-ignore this is fine for tests
    process.resourcesPath = path.join(tmpRoot, 'resources');

    exitMock = vi.fn() as any;
    // @ts-expect-error overriding for test
    process.exit = exitMock;
    consoleErrorMock = vi.fn();
    console.error = consoleErrorMock;
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exit = originalExit;
    console.error = originalConsoleError;
    // @ts-ignore
    process.resourcesPath = originalResourcesPath;
    defaultPluginsDirMock.mockReturnValue('/plugins/default');
    defaultUserPluginsDirMock.mockReturnValue('/plugins/user');
    pluginManagementPaths.prepared = '/plugins/prepared';
    vi.restoreAllMocks();
  });

  const writeScript = (relativePath: string) => {
    const scriptPath = path.join(tmpRoot, relativePath);
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(
      scriptPath,
      `globalThis.__runScriptImports?.push(${JSON.stringify(relativePath)});\n`
    );
    return scriptPath;
  };

  const testScriptImport = async (relativePath: string) => {
    const imports: string[] = [];
    (globalThis as any).__runScriptImports = imports;
    process.argv = ['node', writeScript(relativePath)];
    const runCmdModule = await import('./runCmd');
    runCmdModule.runScript();
    expect(exitMock).not.toHaveBeenCalled();
    // runScript() doesn't await its import; wait so it can't outlive the temp dir.
    await vi.waitFor(() => expect(imports).toContain(relativePath));
    delete (globalThis as any).__runScriptImports;
  };

  it('imports the script when path is inside defaultPluginsDir', () =>
    testScriptImport('plugins/default/my-script.js'));

  it('imports the script when path is inside defaultUserPluginsDir', () =>
    testScriptImport('plugins/user/my-script.js'));

  it('imports the script when path is inside static .plugins dir', () =>
    testScriptImport('resources/.plugins/my-script.js'));

  it('imports the script when path is inside the app-owned prepared directory', () =>
    testScriptImport('plugins/prepared/run-id/my-script.js'));

  it('exits with error when script is outside allowed directories', async () => {
    process.argv = ['node', path.join(tmpRoot, 'not-allowed/my-script.js')];
    // Stop execution like a real exit so the disallowed script is never imported.
    exitMock.mockImplementation(() => {
      throw new Error('process.exit');
    });

    const runCmdModule = await import('./runCmd');
    expect(() => runCmdModule.runScript()).toThrow('process.exit');

    expect(consoleErrorMock).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledWith(1);
  });
});

describe('addRunCmdConsent', () => {
  const AI_ASSISTANT_COMMANDS = ['gh auth', 'az account', 'az cognitiveservices'];

  it.each([
    ['headlamp_ai-assistant'],
    ['headlamp_ai_assistant'],
    ['headlamp_ai-assistantprerelease'],
    ['headlamp_ai_assistantprerelease'],
  ])('pre-populates AI assistant commands for plugin name "%s"', async pluginName => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: {} });
    vi.mocked(saveSettings).mockClear();

    addRunCmdConsent({ name: pluginName });

    expect(saveSettings).toHaveBeenCalledTimes(1);
    const savedSettings = vi.mocked(saveSettings).mock.calls[0][1] as any;
    for (const cmd of AI_ASSISTANT_COMMANDS) {
      expect(savedSettings.confirmedCommands[cmd]).toBe(true);
    }
  });

  it('does not pre-populate the obsolete AKS Desktop script command', async () => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: {} });
    vi.mocked(saveSettings).mockClear();

    addRunCmdConsent({ name: 'aks-desktop' });

    expect(saveSettings).toHaveBeenCalledWith(
      '/fake/settings.json',
      expect.objectContaining({
        confirmedCommands: {},
      })
    );
  });

  it('does not pre-populate AI assistant commands for an unrecognised plugin name', async () => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: {} });
    vi.mocked(saveSettings).mockClear();

    addRunCmdConsent({ name: 'some-other-plugin' });

    const savedSettings = vi.mocked(saveSettings).mock.calls[0]?.[1] as any;
    for (const cmd of AI_ASSISTANT_COMMANDS) {
      expect(savedSettings?.confirmedCommands?.[cmd]).toBeUndefined();
    }
  });

  it('initializes consent settings and pre-populates minikube commands', async () => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({});
    vi.mocked(saveSettings).mockClear();

    addRunCmdConsent({ name: 'headlamp_minikube' });

    const savedSettings = vi.mocked(saveSettings).mock.calls[0][1] as any;
    expect(savedSettings.confirmedCommands['minikube status']).toBe(true);
  });

  it('recognizes the development minikube plugin name', async () => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.stubEnv('NODE_ENV', 'development');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: {} });
    vi.mocked(saveSettings).mockClear();

    addRunCmdConsent({ name: 'minikube' });

    const savedSettings = vi.mocked(saveSettings).mock.calls[0][1] as any;
    expect(savedSettings.confirmedCommands['minikube status']).toBe(true);
    vi.unstubAllEnvs();
  });
});

describe('removeRunCmdConsent', () => {
  it('returns when consent settings do not exist', async () => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({});
    vi.mocked(saveSettings).mockClear();

    removeRunCmdConsent('@headlamp-k8s/minikube');

    expect(saveSettings).not.toHaveBeenCalled();
  });

  it.each([
    ['@headlamp-k8s/minikube', 'minikube status'],
    ['@headlamp-k8s/minikubeprerelease', 'minikube status'],
    ['@headlamp-k8s/ai-assistant', 'gh auth'],
    ['@headlamp-k8s/ai-assistantprerelease', 'gh auth'],
  ])('removes consent for %s', async (pluginName, command) => {
    const { loadSettings, saveSettings } = await import('./settings');
    vi.mocked(loadSettings).mockReturnValueOnce({ confirmedCommands: { [command]: true } });
    vi.mocked(saveSettings).mockClear();

    removeRunCmdConsent(pluginName);

    const savedSettings = vi.mocked(saveSettings).mock.calls[0][1] as any;
    expect(savedSettings.confirmedCommands[command]).toBeUndefined();
  });

  it('removes v2 consent only for the uninstalled package and bundle', async () => {
    const { loadSettings, saveSettings } = await import('./settings');
    const removedKey = `run-command-consent:v2:${JSON.stringify([
      {
        source: 'user',
        packageName: '@example/plugin',
        bundleName: 'example-plugin',
      },
      'minikube',
      ['status'],
    ])}`;
    const retainedKey = removedKey.replace('example-plugin', 'other-bundle');
    vi.mocked(loadSettings).mockReturnValueOnce({
      confirmedCommands: {
        [removedKey]: true,
        [retainedKey]: true,
        'run-command-consent:v2:invalid-json': true,
      },
    });
    vi.mocked(saveSettings).mockClear();

    removeRunCmdConsent('@example/plugin', 'example-plugin');

    const savedSettings = vi.mocked(saveSettings).mock.calls[0][1] as any;
    expect(savedSettings.confirmedCommands[removedKey]).toBeUndefined();
    expect(savedSettings.confirmedCommands[retainedKey]).toBe(true);
    expect(savedSettings.confirmedCommands['run-command-consent:v2:invalid-json']).toBe(true);
  });
});

describe('setupRunCmdHandlers', () => {
  it('does not register handlers without a main window', () => {
    const ipcMain = { on: vi.fn() } as any;

    setupRunCmdHandlers(null, ipcMain);

    expect(ipcMain.on).not.toHaveBeenCalled();
  });

  it('fails closed after the main window or its web contents are destroyed', async () => {
    let windowDestroyed = false;
    let contentsDestroyed = false;
    const handlers = new Map<string, (...args: any[]) => any>();
    const mainFrame = { url: 'https://headlamp.test/' };
    const webContents = {
      id: 7,
      mainFrame,
      on: vi.fn(),
      isDestroyed: () => contentsDestroyed,
    };
    const mainWindow = {
      webContents,
      on: vi.fn(),
      isDestroyed: () => windowDestroyed,
    } as any;
    const ipcMain = {
      on: vi.fn(),
      off: vi.fn(),
      handle: vi.fn((channel: string, handler: (...args: any[]) => any) =>
        handlers.set(channel, handler)
      ),
      removeHandler: vi.fn(),
    } as any;
    setupRunCmdHandlers(mainWindow, ipcMain, [], 'https://headlamp.test/');
    const register = handlers.get('register-plugin-command-capabilities')!;

    windowDestroyed = true;
    await expect(register({ sender: webContents, senderFrame: mainFrame }, [])).resolves.toEqual(
      []
    );
    windowDestroyed = false;
    contentsDestroyed = true;
    await expect(register({ sender: webContents, senderFrame: mainFrame }, [])).resolves.toEqual(
      []
    );
  });

  it('sends permission secrets once per trusted main-frame navigation', async () => {
    const ipcHandlers = new Map<string, (...args: any[]) => void>();
    const webContentsHandlers = new Map<string, (...args: any[]) => void>();
    const send = vi.fn();
    const mainFrame = { url: 'https://headlamp.test/' };
    const mainWindow = {
      webContents: {
        id: 7,
        mainFrame,
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          webContentsHandlers.set(event, handler);
        }),
        send,
      },
      on: vi.fn(),
    } as any;
    const trustedEvent = {
      sender: mainWindow.webContents,
      senderFrame: mainFrame,
    } as any;
    const ipcMain = {
      on: vi.fn((channel: string, handler: (...args: any[]) => void) => {
        ipcHandlers.set(channel, handler);
      }),
      handle: vi.fn((channel: string, handler: (...args: any[]) => void) => {
        ipcHandlers.set(channel, handler);
      }),
      off: vi.fn(),
      removeAllListeners: vi.fn(),
      removeHandler: vi.fn((channel: string) => {
        ipcHandlers.delete(channel);
      }),
    } as any;

    setupRunCmdHandlers(mainWindow, ipcMain, [], 'https://headlamp.test/');
    webContentsHandlers.get('did-frame-navigate')!({}, 'https://headlamp.test/', 200, 'OK', true);
    const requestSecrets = ipcHandlers.get('request-plugin-permission-secrets')!;
    requestSecrets({ sender: { id: 8 }, senderFrame: mainFrame });
    expect(send).not.toHaveBeenCalled();
    requestSecrets(trustedEvent);
    requestSecrets(trustedEvent);
    webContentsHandlers.get('did-frame-navigate')!({}, 'https://headlamp.test/', 200, 'OK', false);
    requestSecrets(trustedEvent);
    webContentsHandlers.get('did-start-navigation')!({}, 'https://headlamp.test/', false, true);
    requestSecrets(trustedEvent);
    webContentsHandlers.get('did-frame-navigate')!({}, 'https://headlamp.test/', 200, 'OK', true);
    requestSecrets(trustedEvent);

    expect(send).toHaveBeenCalledTimes(2);
    expect(ipcHandlers.has('run-command')).toBe(true);
    const permissionSecrets = send.mock.calls[0][1];
    const replacementSecrets = send.mock.calls[1][1];
    expect(permissionSecrets.startClusterProxy).toMatch(/^[0-9a-f]{32}$/);
    expect(replacementSecrets.startClusterProxy).toMatch(/^[0-9a-f]{32}$/);
    expect(replacementSecrets.startClusterProxy).not.toBe(permissionSecrets.startClusterProxy);
    expect(permissionSecrets).not.toHaveProperty('runCmd-scriptjs-azure-aks/azure-api.js');
    const startProxy = ipcHandlers.get('start-cluster-proxy')!;
    await expect(
      startProxy(
        { sender: { id: 8 }, senderFrame: mainFrame },
        { capabilitySecret: replacementSecrets.startClusterProxy }
      )
    ).resolves.toEqual({ success: false, error: 'Cluster proxy caller is invalid.' });
    await expect(
      startProxy(trustedEvent, { capabilitySecret: replacementSecrets.startClusterProxy })
    ).resolves.toEqual({ success: false, error: 'Cluster proxy target is incomplete.' });
    expect(ipcMain.handle).toHaveBeenCalledWith(
      'register-plugin-command-capabilities',
      expect.any(Function)
    );
  });

  it.each([
    ['packaged default', false, false, 0],
    ['packaged opt-in', false, true, 1],
    ['Electron development mode', true, false, 1],
  ])('issues development capabilities for %s', async (_name, isDevelopment, enabled, expected) => {
    const pluginSource = 'console.log("development");';
    const sourceDigest = crypto.createHash('sha256').update(pluginSource).digest('hex');
    const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-development-gate-'));
    const bundleRoot = path.join(pluginRoot, 'example-plugin');
    fs.mkdirSync(bundleRoot);
    fs.writeFileSync(path.join(bundleRoot, 'package.json'), '{"name":"@example/plugin"}');
    fs.writeFileSync(path.join(bundleRoot, 'main.js'), pluginSource);
    const invokeHandlers = new Map<string, (...args: any[]) => any>();
    const webContents = {
      id: 7,
      mainFrame: { url: 'https://headlamp.test/' },
      on: vi.fn(),
      send: vi.fn(),
    };
    const mainWindow = { webContents, on: vi.fn() } as any;
    const ipcMain = {
      on: vi.fn(),
      handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
        invokeHandlers.set(channel, handler);
      }),
      off: vi.fn(),
      removeHandler: vi.fn(),
    } as any;

    setupRunCmdHandlers(
      mainWindow,
      ipcMain,
      [
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          source: 'development',
          grants: [{ tool: 'examplectl', args: ['project', 'list'] }],
        },
      ],
      undefined,
      { development: pluginRoot, user: pluginRoot, shipped: pluginRoot },
      isDevelopment,
      () => enabled
    );
    const capabilities = await invokeHandlers.get('register-plugin-command-capabilities')!(
      { sender: webContents, senderFrame: webContents.mainFrame },
      [
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          path: 'plugins/example-plugin',
          source: 'development',
          type: 'development',
          sourceDigest,
        },
      ]
    );

    expect(capabilities).toHaveLength(expected);
    fs.rmSync(pluginRoot, { recursive: true, force: true });
  });

  it.each(['main-frame navigation', 'window close', 'explicit revocation'])(
    'revokes capabilities on %s',
    async lifecycle => {
      spawnMock.mockClear();
      const pluginSource = 'console.log("shipped");';
      const sourceDigest = crypto.createHash('sha256').update(pluginSource).digest('hex');
      const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-command-register-'));
      const ipcHandlers = new Map<string, (...args: any[]) => any>();
      const invokeHandlers = new Map<string, (...args: any[]) => any>();
      const webContentsHandlers = new Map<string, (...args: any[]) => void>();
      let closeHandler: () => void = () => {};
      const sent: unknown[][] = [];
      const mainFrame = { url: 'https://headlamp.test/' };
      const webContents = {
        id: 7,
        mainFrame,
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          webContentsHandlers.set(event, handler);
        }),
        send: vi.fn(),
      };
      const mainWindow = {
        webContents,
        on: vi.fn((_event: string, handler: typeof closeHandler) => {
          closeHandler = handler;
        }),
      } as any;
      const ipcMain = {
        on: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          ipcHandlers.set(channel, handler);
        }),
        handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
          invokeHandlers.set(channel, handler);
        }),
        removeAllListeners: vi.fn(),
        removeHandler: vi.fn(),
      } as any;
      setupRunCmdHandlers(
        mainWindow,
        ipcMain,
        [
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            source: 'shipped',
            grants: [{ tool: 'examplectl', args: ['project', 'list'] }],
          },
        ],
        'https://headlamp.test/',
        {
          development: pluginRoot,
          user: pluginRoot,
          shipped: pluginRoot,
        }
      );
      webContentsHandlers.get('did-frame-navigate')!({}, 'https://headlamp.test/', 200, 'OK', true);
      const bundleRoot = path.join(pluginRoot, 'example-plugin');
      fs.mkdirSync(bundleRoot);
      fs.writeFileSync(path.join(bundleRoot, 'package.json'), '{"name":"@example/plugin"}');
      fs.writeFileSync(path.join(bundleRoot, 'main.js'), pluginSource);
      const capabilities = await invokeHandlers.get('register-plugin-command-capabilities')!(
        { sender: webContents, senderFrame: mainFrame },
        [
          {
            bundleName: 'example-plugin',
            packageName: '@example/plugin',
            path: 'static-plugins/example-plugin',
            source: 'shipped',
            type: 'shipped',
            sourceDigest,
          },
        ]
      );

      if (lifecycle === 'main-frame navigation') {
        webContentsHandlers.get('did-start-navigation')!(
          {},
          'https://elsewhere.test/',
          false,
          true
        );
      } else if (lifecycle === 'window close') {
        closeHandler();
      } else {
        revokeRunCmdCapabilities(ipcMain);
      }
      await ipcHandlers.get('run-command')!(
        {
          sender: { ...webContents, send: (...message: unknown[]) => sent.push(message) },
          senderFrame: mainFrame,
        },
        {
          id: 'stale-id',
          command: 'examplectl',
          args: ['project', 'list'],
          options: {},
          permissionSecrets: {},
          capability: capabilities[0].capability,
        }
      );

      expect(spawnMock).not.toHaveBeenCalled();
      expect(sent).toEqual([['command-exit', 'stale-id', -2]]);
      fs.rmSync(pluginRoot, { recursive: true, force: true });
    }
  );

  it('fails closed for invalid registration frames and provider authorization', async () => {
    const source = 'console.log("provider");';
    const sourceDigest = crypto.createHash('sha256').update(source).digest('hex');
    const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-provider-auth-'));
    const bundle = path.join(pluginRoot, 'example-plugin');
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, 'package.json'), '{"name":"@example/plugin"}');
    fs.writeFileSync(path.join(bundle, 'main.js'), source);
    const invokeHandlers = new Map<string, (...args: any[]) => any>();
    const webContentsHandlers = new Map<string, (...args: any[]) => void>();
    const mainFrame = { url: 'https://headlamp.test/' };
    const webContents = {
      id: 7,
      mainFrame,
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        webContentsHandlers.set(event, handler);
      }),
      send: vi.fn(),
    };
    const mainWindow = { webContents, on: vi.fn() } as any;
    const ipcMain = {
      on: vi.fn(),
      handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
        invokeHandlers.set(channel, handler);
      }),
      off: vi.fn(),
      removeHandler: vi.fn(),
    } as any;
    const provider = { id: 'example', type: 'example', tools: { cli: 'examplectl' } };
    const privateCapabilities = setupRunCmdHandlers(
      mainWindow,
      ipcMain,
      [
        {
          bundleName: 'example-plugin',
          packageName: '@example/plugin',
          source: 'shipped',
          grants: [],
          clusterRegistrationProviders: [provider],
        },
      ],
      'https://headlamp.test/',
      { development: pluginRoot, user: pluginRoot, shipped: pluginRoot }
    )!;

    const register = invokeHandlers.get('register-plugin-command-capabilities')!;
    webContentsHandlers.get('did-frame-navigate')!({}, 'https://headlamp.test/', 200, 'OK', true);
    const registration = [
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 'static-plugins/example-plugin',
        source: 'shipped',
        type: 'shipped',
        sourceDigest,
      },
    ];
    await expect(
      register({ sender: { id: 8 }, senderFrame: mainFrame }, registration)
    ).resolves.toEqual([]);
    await expect(
      register(
        { sender: webContents, senderFrame: { url: 'https://headlamp.test/' } },
        registration
      )
    ).resolves.toEqual([]);
    await expect(
      register(
        { sender: webContents, senderFrame: { url: 'https://untrusted.test/' } },
        registration
      )
    ).resolves.toEqual([]);
    const capabilities = await register(
      { sender: webContents, senderFrame: mainFrame },
      registration
    );
    expect(capabilities).toHaveLength(1);
    await expect(
      register({ sender: webContents, senderFrame: mainFrame }, registration)
    ).resolves.toEqual([]);

    const capability = capabilities[0].capability;
    expect(
      privateCapabilities.authorizeClusterRegistration(
        { sender: webContents, senderFrame: mainFrame } as any,
        'example',
        capability
      )
    ).toBe(provider);
    for (const event of [
      { sender: { id: 8 }, senderFrame: mainFrame },
      { sender: webContents, senderFrame: { url: 'https://untrusted.test/' } },
    ]) {
      expect(
        privateCapabilities.authorizeClusterRegistration(event as any, 'example', capability)
      ).toBeUndefined();
    }
    expect(
      privateCapabilities.authorizeClusterRegistration(
        { sender: webContents, senderFrame: mainFrame } as any,
        'missing',
        capability
      )
    ).toBeUndefined();
    expect(
      privateCapabilities.authorizeClusterRegistration(
        { sender: webContents, senderFrame: mainFrame } as any,
        'example',
        'f'.repeat(64)
      )
    ).toBeUndefined();
    fs.rmSync(pluginRoot, { recursive: true, force: true });
  });

  it('rejects subframe registration and replaces an existing invoke handler', async () => {
    const invokeHandlers = new Map<string, (...args: any[]) => any>();
    const webContentsHandlers = new Map<string, (...args: any[]) => void>();
    const mainFrame = { url: 'https://headlamp.test/' };
    const webContents = {
      id: 7,
      mainFrame,
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        webContentsHandlers.set(event, handler);
      }),
      send: vi.fn(),
    };
    const mainWindow = { webContents, on: vi.fn() } as any;
    const ipcMain = {
      on: vi.fn(),
      handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
        if (invokeHandlers.has(channel)) {
          throw new Error('duplicate handler');
        }
        invokeHandlers.set(channel, handler);
      }),
      off: vi.fn(),
      removeAllListeners: vi.fn(),
      removeHandler: vi.fn((channel: string) => invokeHandlers.delete(channel)),
    } as any;
    const policies = [
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        source: 'shipped' as const,
        grants: [{ tool: 'examplectl', args: ['project', 'list'] }],
      },
    ];

    setupRunCmdHandlers(mainWindow, ipcMain, policies, 'https://headlamp.test/');
    webContentsHandlers.get('did-frame-navigate')!({}, 'https://headlamp.test/', 200, 'OK', true);
    const register = invokeHandlers.get('register-plugin-command-capabilities')!;
    const registrations = [
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        path: 'static-plugins/example-plugin',
        source: 'shipped',
        type: 'shipped',
      },
    ];

    expect(
      await register(
        { sender: webContents, senderFrame: { url: 'https://headlamp.test/' } },
        registrations
      )
    ).toEqual([]);
    expect(() =>
      setupRunCmdHandlers(mainWindow, ipcMain, policies, 'https://headlamp.test/')
    ).not.toThrow();
    expect(ipcMain.off).toHaveBeenCalledWith(
      'request-plugin-permission-secrets',
      expect.any(Function)
    );
    expect(ipcMain.off).toHaveBeenCalledWith('run-command', expect.any(Function));
    expect(ipcMain.removeAllListeners).not.toHaveBeenCalled();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith('register-plugin-command-capabilities');
  });
});

describe('GitHub OAuth command-capability grant', () => {
  async function registerGrantedPlugins() {
    const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-github-oauth-grant-'));
    const sourceDigest = (bundleName: string) => {
      const source = `console.log(${JSON.stringify(bundleName)});`;
      fs.mkdirSync(path.join(pluginRoot, bundleName));
      fs.writeFileSync(
        path.join(pluginRoot, bundleName, 'package.json'),
        JSON.stringify({ name: `@example/${bundleName}` })
      );
      fs.writeFileSync(path.join(pluginRoot, bundleName, 'main.js'), source);
      return crypto.createHash('sha256').update(source).digest('hex');
    };
    const registrations = ['oauth-plugin', 'other-plugin', 'named-only-plugin'].map(bundleName => ({
      bundleName,
      packageName: `@example/${bundleName}`,
      path: `static-plugins/${bundleName}`,
      source: 'shipped',
      type: 'shipped',
      sourceDigest: sourceDigest(bundleName),
    }));
    const invokeHandlers = new Map<string, (...args: any[]) => any>();
    const eventHandlers = new Map<string, (...args: any[]) => any>();
    const webContentsHandlers = new Map<string, (...args: any[]) => void>();
    const webContents = {
      id: 7,
      mainFrame: { url: 'https://headlamp.test/' },
      on: vi.fn((event: string, handler: (...args: any[]) => void) => {
        webContentsHandlers.set(event, handler);
      }),
      send: vi.fn(),
    };
    let destroyed = false;
    const mainWindow = { webContents, on: vi.fn(), isDestroyed: () => destroyed } as any;
    const ipcMain = {
      on: vi.fn((channel: string, handler: (...args: any[]) => any) => {
        eventHandlers.set(channel, handler);
      }),
      handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
        invokeHandlers.set(channel, handler);
      }),
      off: vi.fn(),
      removeHandler: vi.fn(),
    } as any;
    const grants = [{ tool: 'examplectl', args: ['list'] }];
    const privateCapabilities = setupRunCmdHandlers(
      mainWindow,
      ipcMain,
      [
        {
          bundleName: 'oauth-plugin',
          packageName: '@example/oauth-plugin',
          source: 'shipped',
          grants,
          githubOAuth: true,
          privateCapabilities: ['exampleOAuth'],
        },
        {
          bundleName: 'other-plugin',
          packageName: '@example/other-plugin',
          source: 'shipped',
          grants,
          privateCapabilities: ['githubOAuth'],
        },
        {
          bundleName: 'named-only-plugin',
          packageName: '@example/named-only-plugin',
          source: 'shipped',
          grants: [],
          privateCapabilities: ['namedOnly'],
        },
      ],
      'https://headlamp.test/',
      { development: pluginRoot, user: pluginRoot, shipped: pluginRoot }
    )!;
    webContentsHandlers.get('did-frame-navigate')!({}, 'https://headlamp.test/', 200, 'OK', true);
    const event = { sender: webContents, senderFrame: webContents.mainFrame } as any;
    const capabilities = await invokeHandlers.get('register-plugin-command-capabilities')!(
      event,
      registrations
    );
    fs.rmSync(pluginRoot, { recursive: true, force: true });
    return {
      capabilities,
      event,
      privateCapabilities,
      eventHandlers,
      webContents,
      webContentsHandlers,
      destroy: () => (destroyed = true),
    };
  }

  it('publishes the optional grant only for the granted identity', async () => {
    const { capabilities } = await registerGrantedPlugins();

    expect(capabilities).toHaveLength(3);
    expect(capabilities[0]).toMatchObject({
      bundleName: 'oauth-plugin',
      githubOAuth: true,
      privateCapabilities: ['exampleOAuth'],
    });
    expect(capabilities[1]).not.toHaveProperty('githubOAuth');
    expect(capabilities[1]).toMatchObject({ privateCapabilities: ['githubOAuth'] });
    expect(capabilities[2]).toMatchObject({
      bundleName: 'named-only-plugin',
      privateCapabilities: ['namedOnly'],
    });
    expect(capabilities[2]).not.toHaveProperty('githubOAuth');
  });

  it('authorizes only the granted capability from the trusted main frame', async () => {
    const { capabilities, event, privateCapabilities, webContents } =
      await registerGrantedPlugins();
    const [oauth, other, namedOnly] = capabilities.map((capability: any) => capability.capability);

    expect(privateCapabilities.authorizeGitHubOAuth(event, oauth)).toBe(true);
    expect(privateCapabilities.isGitHubOAuthCapabilityLive(oauth)).toBe(true);
    expect(privateCapabilities.authorizePrivateCapability(event, oauth, 'exampleOAuth')).toBe(true);
    expect(privateCapabilities.isPrivateCapabilityLive(oauth, 'exampleOAuth')).toBe(true);
    expect(privateCapabilities.authorizePrivateCapability(event, oauth, 'githubOAuth')).toBe(false);
    expect(privateCapabilities.isPrivateCapabilityLive(oauth, 'githubOAuth')).toBe(false);
    expect(privateCapabilities.authorizePrivateCapability(event, oauth, 'missing')).toBe(false);
    expect(privateCapabilities.authorizeGitHubOAuth(event, other)).toBe(false);
    expect(privateCapabilities.isGitHubOAuthCapabilityLive(other)).toBe(false);
    expect(privateCapabilities.authorizePrivateCapability(event, other, 'githubOAuth')).toBe(true);
    expect(privateCapabilities.isPrivateCapabilityLive(other, 'githubOAuth')).toBe(true);
    expect(privateCapabilities.authorizePrivateCapability(event, namedOnly, 'namedOnly')).toBe(
      true
    );
    expect(privateCapabilities.isPrivateCapabilityLive(namedOnly, 'namedOnly')).toBe(true);
    expect(privateCapabilities.authorizeGitHubOAuth(event, namedOnly)).toBe(false);
    expect(privateCapabilities.authorizePrivateCapability(event, other, 'exampleOAuth')).toBe(
      false
    );
    expect(privateCapabilities.authorizeGitHubOAuth(event, 'f'.repeat(64))).toBe(false);
    expect(privateCapabilities.authorizeGitHubOAuth(event, undefined as never)).toBe(false);
    expect(
      privateCapabilities.authorizeGitHubOAuth(
        { sender: webContents, senderFrame: { url: 'https://headlamp.test/' } } as any,
        oauth
      )
    ).toBe(false);
    expect(
      privateCapabilities.authorizePrivateCapability(
        { sender: webContents, senderFrame: { url: 'https://headlamp.test/' } } as any,
        oauth,
        'exampleOAuth'
      )
    ).toBe(false);
    expect(
      privateCapabilities.authorizeGitHubOAuth(
        { sender: { id: 7 }, senderFrame: webContents.mainFrame } as any,
        oauth
      )
    ).toBe(false);
    expect(
      privateCapabilities.authorizePrivateCapability(
        { sender: { id: 7 }, senderFrame: webContents.mainFrame } as any,
        oauth,
        'exampleOAuth'
      )
    ).toBe(false);
    webContents.mainFrame.url = 'https://attacker.example/';
    expect(privateCapabilities.authorizeGitHubOAuth(event, oauth)).toBe(false);
    expect(privateCapabilities.isGitHubOAuthCapabilityLive(oauth)).toBe(false);
    expect(privateCapabilities.authorizePrivateCapability(event, oauth, 'exampleOAuth')).toBe(
      false
    );
    expect(privateCapabilities.isPrivateCapabilityLive(oauth, 'exampleOAuth')).toBe(false);
  });

  it('does not turn a named-only grant into command execution permission', async () => {
    const { capabilities, event, eventHandlers } = await registerGrantedPlugins();
    const namedOnly = capabilities[2].capability;

    await eventHandlers.get('run-command')!(event, {
      id: 'named-only-denied',
      command: 'examplectl',
      args: ['list'],
      options: {},
      permissionSecrets: {},
      capability: namedOnly,
    });

    expect(event.sender.send).toHaveBeenCalledWith('command-exit', 'named-only-denied', -2);
  });

  it.each(['main-frame navigation', 'window destruction'])(
    'reports the grant as no longer live after %s',
    async lifecycle => {
      const {
        capabilities,
        event,
        privateCapabilities,
        webContents,
        webContentsHandlers,
        destroy,
      } = await registerGrantedPlugins();
      const oauth = capabilities[0].capability;

      if (lifecycle === 'window destruction') destroy();
      else
        webContentsHandlers.get('did-start-navigation')!({}, 'https://headlamp.test/', false, true);

      expect(privateCapabilities.isGitHubOAuthCapabilityLive(oauth)).toBe(false);
      expect(privateCapabilities.isPrivateCapabilityLive(oauth, 'exampleOAuth')).toBe(false);
      if (lifecycle !== 'window destruction') {
        webContents.mainFrame.url = 'https://attacker.example/';
        webContents.mainFrame.url = 'https://headlamp.test/';
        expect(privateCapabilities.authorizeGitHubOAuth(event, oauth)).toBe(false);
        expect(privateCapabilities.isGitHubOAuthCapabilityLive(oauth)).toBe(false);
        expect(privateCapabilities.authorizePrivateCapability(event, oauth, 'exampleOAuth')).toBe(
          false
        );
        expect(privateCapabilities.isPrivateCapabilityLive(oauth, 'exampleOAuth')).toBe(false);
      }
    }
  );
});

describe('app-owned command environment', () => {
  it('uses a resource callback after shell setup without mutating its input', () => {
    const directory = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'command environment-'))
    );
    try {
      fs.writeFileSync(
        path.join(directory, 'environment.cjs'),
        'exports.configureEnvironment = (env, manifest, root) => { env.PATH = root + ":" + env.PATH; return env; };'
      );
      const environment = { PATH: '/shell', HOME: '/home' };
      expect(
        applyCommandEnvironment(environment, { commandEnvironment: 'environment.cjs' }, directory)
      ).toEqual({ PATH: `${directory}:/shell`, HOME: '/home' });
      expect(environment.PATH).toBe('/shell');
      fs.writeFileSync(
        path.join(directory, 'null-prototype.cjs'),
        'exports.configureEnvironment = env => Object.assign(Object.create(null), env);'
      );
      expect(
        applyCommandEnvironment(
          environment,
          { commandEnvironment: 'null-prototype.cjs' },
          directory
        )
      ).toEqual(environment);
      expect(applyCommandEnvironment(environment, {}, '/absent')).toEqual(environment);
      for (const modulePath of [
        '../outside.cjs',
        '/tmp/outside.cjs',
        'C:\\outside.cjs',
        'file.js',
      ]) {
        expect(() =>
          applyCommandEnvironment(environment, { commandEnvironment: modulePath }, directory)
        ).toThrow();
      }
      fs.mkdirSync(path.join(directory, '.plugins'));
      fs.copyFileSync(
        path.join(directory, 'environment.cjs'),
        path.join(directory, '.plugins', 'plugin.cjs')
      );
      expect(() =>
        applyCommandEnvironment(
          environment,
          { commandEnvironment: '.plugins/plugin.cjs' },
          directory
        )
      ).toThrow('app-owned resource');
      for (const [index, source] of [
        'exports.configureEnvironment = () => { throw new Error("unavailable"); };',
        'exports.configureEnvironment = () => ({ PATH: 1 });',
        'exports.configureEnvironment = () => ({ PATH: undefined });',
        'exports.configureEnvironment = async () => ({});',
        'exports.configureEnvironment = () => new Date();',
        'exports.configureEnvironment = () => new (class Environment {})();',
        'module.exports = {};',
      ].entries()) {
        fs.writeFileSync(path.join(directory, `invalid-${index}.cjs`), source);
        expect(() =>
          applyCommandEnvironment(
            environment,
            { commandEnvironment: `invalid-${index}.cjs` },
            directory
          )
        ).toThrow();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('command consent', () => {
  const fakeMainWindow = { id: 1 } as any;
  const permissionSecrets = { 'runCmd-gh': 99 };
  const eventData = {
    id: 'test-id',
    command: 'gh',
    args: ['auth', 'token'],
    options: {},
    permissionSecrets: { 'runCmd-gh': 99 },
  };
  let fakeEvent: any;

  beforeEach(async () => {
    const { loadSettings } = await import('./settings');
    // No saved answer for "gh auth", so the consent dialog is shown.
    vi.mocked(loadSettings).mockReturnValue({ confirmedCommands: {} });
    getShellEnvironmentMock.mockReset();
    getShellEnvironmentMock.mockResolvedValue(shellEnvironment);
    spawnMock.mockReset();
    spawnMock.mockReturnValue(
      Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      })
    );
    showMessageBoxSyncMock.mockReset();
    fakeEvent = { sender: { send: vi.fn() } } as any;
  });

  it('does not run the command when the user denies consent', async () => {
    // Second button is Deny.
    showMessageBoxSyncMock.mockReturnValue(1);

    await handleRunCommand(fakeEvent, eventData, fakeMainWindow, permissionSecrets);

    expect(showMessageBoxSyncMock).toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(fakeEvent.sender.send).toHaveBeenCalledWith('command-exit', 'test-id', -3);
  });

  it('runs the command when the user allows it', async () => {
    // First button is Allow.
    showMessageBoxSyncMock.mockReturnValue(0);

    await handleRunCommand(fakeEvent, eventData, fakeMainWindow, permissionSecrets);

    expect(showMessageBoxSyncMock).toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalled();
  });
});
