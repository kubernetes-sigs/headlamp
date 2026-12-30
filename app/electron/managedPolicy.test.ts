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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyManagedBackendPolicy,
  loadManagedPolicy,
  spawnBackendWithManagedPolicy,
} from './managedPolicy';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-policy-'));
  temporaryDirectories.push(directory);
  return directory;
}

function commandResult(stdout: string | Buffer) {
  return Promise.resolve({ stdout, stderr: Buffer.alloc(0) });
}

function windowsHelperRun(
  options: {
    found?: boolean;
    rawPolicy?: string;
    invalidType?: boolean;
    programData?: string;
  } = {}
): any {
  const payload = {
    programData: options.programData ?? String.raw`C:\ProgramData`,
    found: options.found ?? false,
    ...(options.rawPolicy !== undefined ? { rawPolicy: options.rawPolicy } : {}),
    ...(options.invalidType ? { invalidType: true } : {}),
  };
  return testRunner.fn(async () => commandResult(Buffer.from(JSON.stringify(payload), 'utf8')));
}

function registryRun(
  value: string,
  options: { invalidType?: boolean; programData?: string } = {}
): any {
  return windowsHelperRun({
    found: true,
    rawPolicy: value,
    invalidType: options.invalidType,
    programData: options.programData,
  });
}

function macOSPlist(value: string): string {
  const escaped = value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>PolicyJSON</key><string>${escaped}</string>
</dict></plist>`;
}

function macOSManagedPreference(value: string): string {
  const filename = path.join(temporaryDirectory(), 'managed.plist');
  fs.writeFileSync(filename, macOSPlist(value));
  return filename;
}

afterEach(() => {
  testRunner.restoreAllMocks();
  temporaryDirectories
    .splice(0)
    .forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
});

describe('managed desktop policy', () => {
  it('loads Windows registry policy and materializes admin settings', async () => {
    const run = registryRun('{"defaults":{"theme":"dark"},"backend":{"log-level":"warn"}}');
    const directory = temporaryDirectory();

    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: {},
      userDataPath: directory,
      backendExecutable: String.raw`D:\Headlamp\headlamp-server.exe`,
      run,
    });

    expect(policy.source).toBe('windows-registry');
    expect(policy.backend).toEqual({ 'log-level': 'warn' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      String.raw`D:\Headlamp\headlamp-server.exe`,
      ['read-windows-policy', 'headlamp'],
      expect.objectContaining({ encoding: 'buffer', timeout: 5000, windowsHide: true })
    );
    expect(JSON.parse(fs.readFileSync(policy.adminSettingsPath!, 'utf8'))).toEqual({
      defaults: { theme: 'dark' },
    });
  });

  it('uses the product name for the Windows policy location', async () => {
    const run = registryRun('{"defaults":{"theme":"dark"}}');
    const directory = temporaryDirectory();

    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: {},
      userDataPath: directory,
      backendExecutable: String.raw`C:\Program Files\Example\headlamp-server.exe`,
      run,
      productName: 'Example Desktop',
    });

    expect(policy.source).toBe('windows-registry');
    expect(run).toHaveBeenCalledWith(
      String.raw`C:\Program Files\Example\headlamp-server.exe`,
      ['read-windows-policy', 'example-desktop'],
      expect.objectContaining({ timeout: 5000, encoding: 'buffer' })
    );
    expect(policy.adminSettingsPath).toBe(path.join(directory, 'managed-policy-settings.json'));
  });

  it('does not use the user-controllable ProgramData environment value', async () => {
    const readPaths: string[] = [];
    testRunner.spyOn(fs, 'readFileSync').mockImplementation(filename => {
      readPaths.push(String(filename));
      const error = Object.assign(new Error('missing'), { code: 'ENOENT' });
      throw error;
    });

    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: { ProgramData: 'C:\\Users\\user\\Policy' },
      userDataPath: temporaryDirectory(),
      run: windowsHelperRun({ found: false, programData: String.raw`C:\ProgramData` }),
    });

    expect(policy).toEqual({ backend: {} });
    expect(readPaths).toContain(String.raw`C:\ProgramData\Headlamp\settings.json`);
    expect(readPaths).not.toContain('C:\\Users\\user\\Policy\\Headlamp\\settings.json');
  });

  it('resolves machine settings from a non-C Windows system drive without using PowerShell or env vars', async () => {
    const readPaths: string[] = [];
    testRunner.spyOn(fs, 'readFileSync').mockImplementation(filename => {
      readPaths.push(String(filename));
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const run = windowsHelperRun({ found: false, programData: String.raw`D:\ProgramData` });
    await loadManagedPolicy({
      platform: 'win32',
      env: {
        SystemRoot: 'E:\\Windows',
        windir: 'E:\\Windows',
        ProgramData: 'C:\\Users\\user\\Policy',
      },
      userDataPath: temporaryDirectory(),
      backendExecutable: String.raw`D:\App\headlamp-server.exe`,
      run,
    });

    expect(run).toHaveBeenCalledWith(
      String.raw`D:\App\headlamp-server.exe`,
      ['read-windows-policy', 'headlamp'],
      expect.any(Object)
    );
    expect(readPaths).toContain(String.raw`D:\ProgramData\Headlamp\settings.json`);
    expect(readPaths).not.toContain('C:\\Users\\user\\Policy\\Headlamp\\settings.json');
    expect(readPaths).not.toContain(String.raw`E:\ProgramData\Headlamp\settings.json`);
  });

  it('prefers Windows registry policy over an environment-selected file', async () => {
    const directory = temporaryDirectory();
    const explicit = path.join(directory, 'user-policy.json');
    fs.writeFileSync(explicit, '{"defaults":{"theme":"light"}}');

    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: { HEADLAMP_ADMIN_SETTINGS: explicit },
      userDataPath: directory,
      run: registryRun('{"defaults":{"theme":"dark"}}'),
    });

    expect(policy.source).toBe('windows-registry');
    expect(JSON.parse(fs.readFileSync(policy.adminSettingsPath!, 'utf8'))).toEqual({
      defaults: { theme: 'dark' },
    });
  });

  it('loads multiline JSON from a Windows registry value', async () => {
    const run = registryRun('{\n  "backend": {\n    "log-level": "warn"\n  }\n}');

    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: {},
      userDataPath: temporaryDirectory(),
      run,
    });

    expect(policy.backend).toEqual({ 'log-level': 'warn' });
  });

  it('reads non-ASCII Windows policy values from UTF-8 helper output', async () => {
    const run = registryRun('{"defaults":{"plugins":{"example":{"label":"こんにちは 🌐"}}}}');
    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: {},
      userDataPath: temporaryDirectory(),
      run,
    });

    expect(JSON.parse(fs.readFileSync(policy.adminSettingsPath!, 'utf8'))).toEqual({
      defaults: { plugins: { example: { label: 'こんにちは 🌐' } } },
    });
  });

  it('propagates Windows registry access and type failures and falls back only when absent', async () => {
    const accessError = Object.assign(new Error('registry access denied'), {
      status: 1,
      stderr: Buffer.from('Access is denied'),
    });
    await expect(
      loadManagedPolicy({
        platform: 'win32',
        env: {},
        userDataPath: temporaryDirectory(),
        run: testRunner.fn(() => {
          throw accessError;
        }),
      })
    ).rejects.toThrow(accessError);

    await expect(
      loadManagedPolicy({
        platform: 'win32',
        env: {},
        userDataPath: temporaryDirectory(),
        run: windowsHelperRun({ found: true, invalidType: true }),
      })
    ).rejects.toThrow(/must be a string registry value/);

    const missingRun = windowsHelperRun({ found: false });
    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: {},
      userDataPath: temporaryDirectory(),
      run: missingRun,
    });
    expect(policy).toEqual({ backend: {} });
    expect(missingRun).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed enterprise policy instead of falling back', async () => {
    await expect(
      loadManagedPolicy({
        platform: 'win32',
        env: {},
        userDataPath: temporaryDirectory(),
        run: registryRun('[]'),
      })
    ).rejects.toThrow(/must contain a JSON object/);

    const filename = macOSManagedPreference('[]');
    await expect(
      loadManagedPolicy({
        platform: 'darwin',
        userDataPath: temporaryDirectory(),
        run: testRunner.fn(async () => commandResult(macOSPlist('[]'))) as any,
        macosManagedPreferencePaths: [filename],
      })
    ).rejects.toThrow(/must contain a JSON object/);
  });

  it('loads a macOS managed preference', async () => {
    const filename = macOSManagedPreference('{"backend":{"cache-enabled":true}}');
    const run = testRunner.fn(async () =>
      commandResult(macOSPlist('{"backend":{"cache-enabled":true}}'))
    );

    const policy = await loadManagedPolicy({
      platform: 'darwin',
      env: {},
      userDataPath: temporaryDirectory(),
      run,
      macosManagedPreferencePaths: [filename],
    });

    expect(policy.source).toBe('macos-managed-preferences');
    expect(policy.backend).toEqual({ 'cache-enabled': true });
    expect(run).toHaveBeenCalledWith(
      '/usr/bin/plutil',
      ['-convert', 'xml1', '-o', '-', filename],
      expect.objectContaining({
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
  });

  it('does not trust an alternate Windows root supplied through the environment', async () => {
    const executables: string[] = [];
    const readPaths: string[] = [];
    testRunner.spyOn(fs, 'readFileSync').mockImplementation(filename => {
      readPaths.push(String(filename));
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    await loadManagedPolicy({
      platform: 'win32',
      env: { SystemRoot: 'D:\\Windows', windir: 'D:\\Windows', ProgramData: 'D:\\FakeData' },
      userDataPath: temporaryDirectory(),
      backendExecutable: String.raw`C:\Program Files\Headlamp\headlamp-server.exe`,
      run: testRunner.fn(async (file: string) => {
        executables.push(file);
        return commandResult(
          JSON.stringify({ programData: String.raw`C:\ProgramData`, found: false })
        );
      }) as any,
    });

    expect(executables).toEqual([String.raw`C:\Program Files\Headlamp\headlamp-server.exe`]);
    expect(readPaths).toContain(String.raw`C:\ProgramData\Headlamp\settings.json`);
    expect(readPaths).not.toContain(String.raw`D:\ProgramData\Headlamp\settings.json`);
    expect(readPaths).not.toContain(String.raw`D:\FakeData\Headlamp\settings.json`);
  });

  it('ignores nested PolicyJSON keys and decodes uppercase hex XML entities in macOS plists', async () => {
    const filename = path.join(temporaryDirectory(), 'nested.plist');
    fs.writeFileSync(filename, 'placeholder');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>OtherSettings</key>
  <dict>
    <key>PolicyJSON</key>
    <string>{"backend":{"log-level":"error"}}</string>
  </dict>
  <key>PolicyJSON</key>
  <string>{"backend":{"log-level":"&#X64;ebug"}}</string>
</dict></plist>`;

    const policy = await loadManagedPolicy({
      platform: 'darwin',
      env: {},
      userDataPath: temporaryDirectory(),
      run: testRunner.fn(async () => commandResult(plist)) as any,
      macosManagedPreferencePaths: [filename],
    });

    expect(policy.source).toBe('macos-managed-preferences');
    expect(policy.backend).toEqual({ 'log-level': 'debug' });
  });

  it('checks user-scoped macOS managed preferences before device-wide preferences and fails closed on EACCES', async () => {
    const statPaths: string[] = [];
    testRunner.spyOn(fs, 'statSync').mockImplementation(filename => {
      statPaths.push(String(filename));
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    await loadManagedPolicy({
      platform: 'darwin',
      env: {},
      userDataPath: temporaryDirectory(),
      run: testRunner.fn() as any,
      appId: 'io.example.desktop',
    });

    expect(statPaths).toEqual([
      `/Library/Managed Preferences/${os.userInfo().username}/io.example.desktop.plist`,
      '/Library/Managed Preferences/io.example.desktop.plist',
    ]);

    testRunner.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    await expect(
      loadManagedPolicy({
        platform: 'darwin',
        env: {},
        userDataPath: temporaryDirectory(),
        run: testRunner.fn() as any,
        appId: 'io.example.desktop',
      })
    ).rejects.toThrow('permission denied');
  });

  it('prefers a macOS managed preference over an environment-selected file', async () => {
    const directory = temporaryDirectory();
    const explicit = path.join(directory, 'user-policy.json');
    fs.writeFileSync(explicit, '{"defaults":{"theme":"light"}}');
    const filename = macOSManagedPreference('{"defaults":{"theme":"dark"}}');
    const run = testRunner.fn(async () =>
      commandResult(macOSPlist('{"defaults":{"theme":"dark"}}'))
    );

    const policy = await loadManagedPolicy({
      platform: 'darwin',
      env: { HEADLAMP_ADMIN_SETTINGS: explicit },
      userDataPath: directory,
      run,
      macosManagedPreferencePaths: [filename],
    });

    expect(policy.source).toBe('macos-managed-preferences');
    expect(JSON.parse(fs.readFileSync(policy.adminSettingsPath!, 'utf8'))).toEqual({
      defaults: { theme: 'dark' },
    });
  });

  it('falls back only when a macOS managed preference is absent', async () => {
    const run = testRunner.fn(async () => commandResult('unexpected'));
    const policy = await loadManagedPolicy({
      platform: 'darwin',
      env: {},
      userDataPath: temporaryDirectory(),
      run: run as any,
      macosManagedPreferencePaths: [],
    });
    expect(policy).toEqual({ backend: {} });
    expect(run).not.toHaveBeenCalled();

    const filename = macOSManagedPreference('{}');
    const accessError = Object.assign(new Error('defaults read failed'), {
      status: 1,
      stderr: Buffer.from('Permission denied'),
    });
    await expect(
      loadManagedPolicy({
        platform: 'darwin',
        env: {},
        userDataPath: temporaryDirectory(),
        run: testRunner.fn(() => {
          throw accessError;
        }) as any,
        macosManagedPreferencePaths: [filename],
      })
    ).rejects.toThrow(accessError);
  });

  it('passes an invalid explicit file to the backend for fail-closed validation', async () => {
    const directory = temporaryDirectory();
    const filename = path.join(directory, 'invalid.json');
    fs.writeFileSync(filename, 'not json');

    const policy = await loadManagedPolicy({
      platform: 'win32',
      env: { HEADLAMP_ADMIN_SETTINGS: filename },
      userDataPath: directory,
      run: windowsHelperRun({ found: false }),
    });

    expect(policy.source).toBe('managed-file');
    expect(policy.adminSettingsPath).toBe(filename);
  });

  it('does not double-decode a JSON string in a policy file', async () => {
    const directory = temporaryDirectory();
    const filename = path.join(directory, 'string.json');
    fs.writeFileSync(filename, '"{}"');

    const policy = await loadManagedPolicy({
      platform: 'linux',
      env: { HEADLAMP_ADMIN_SETTINGS: filename },
      userDataPath: directory,
    });

    expect(policy.adminSettingsPath).toBe(filename);
  });

  it('does not hide unexpected policy file access failures', async () => {
    const filename = path.join(temporaryDirectory(), 'policy.json');
    const error = Object.assign(new Error('access denied'), { code: 'EACCES' });
    testRunner.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw error;
    });

    await expect(
      loadManagedPolicy({
        platform: 'linux',
        env: { HEADLAMP_ADMIN_SETTINGS: filename },
        userDataPath: temporaryDirectory(),
      })
    ).rejects.toThrow('access denied');
  });

  it('keeps backend policy out of the browser admin settings document', async () => {
    const directory = temporaryDirectory();
    const filename = path.join(directory, 'policy.json');
    fs.writeFileSync(filename, '{"defaults":{"theme":"dark"},"backend":{"log-level":"warn"}}');

    const policy = await loadManagedPolicy({
      platform: 'linux',
      env: { HEADLAMP_ADMIN_SETTINGS: filename },
      userDataPath: directory,
    });

    expect(JSON.parse(fs.readFileSync(policy.adminSettingsPath!, 'utf8'))).toEqual({
      defaults: { theme: 'dark' },
    });
    expect(applyManagedBackendPolicy(policy, {}, []).diagnostics).toEqual(
      expect.arrayContaining([
        { key: 'settings', source: 'managed-file' },
        { key: 'backend.log-level', source: 'managed-file' },
      ])
    );
    expect(
      applyManagedBackendPolicy(policy, { HEADLAMP_CONFIG_LOG_LEVEL: 'debug' }, []).diagnostics
    ).toContainEqual({ key: 'backend.log-level', source: 'environment' });
  });

  it('uses the app bundle identifier for macOS managed preferences', async () => {
    const filename = macOSManagedPreference('{"backend":{"cache-enabled":true}}');
    const run = testRunner.fn(async () =>
      commandResult(macOSPlist('{"backend":{"cache-enabled":true}}'))
    );

    await loadManagedPolicy({
      platform: 'darwin',
      env: {},
      userDataPath: temporaryDirectory(),
      run,
      productName: 'Example Desktop',
      appId: 'io.example.desktop',
      macosManagedPreferencePaths: [filename],
    });

    expect(run).toHaveBeenCalledWith(
      '/usr/bin/plutil',
      ['-convert', 'xml1', '-o', '-', filename],
      expect.objectContaining({ timeout: 5000 })
    );
  });

  it('preserves Unicode in macOS managed preferences', async () => {
    const filename = macOSManagedPreference('{"backend":{"log-level":"詳細"}}');
    const run = testRunner.fn(async () =>
      commandResult(Buffer.from(macOSPlist('{"backend":{"log-level":"詳細"}}')))
    );

    const policy = await loadManagedPolicy({
      platform: 'darwin',
      env: {},
      userDataPath: temporaryDirectory(),
      run,
      macosManagedPreferencePaths: [filename],
    });

    expect(policy.backend).toEqual({ 'log-level': '詳細' });
  });

  it('applies command line, environment, policy, then default precedence', async () => {
    const result = applyManagedBackendPolicy(
      {
        source: 'windows-registry',
        backend: {
          'log-level': 'warn',
          'cache-enabled': true,
          'watch-plugins-changes': false,
        },
      },
      { HEADLAMP_CONFIG_CACHE_ENABLED: 'false' },
      ['--log-level=debug']
    );

    expect(result.environment.HEADLAMP_CONFIG_CACHE_ENABLED).toBe('false');
    expect(result.environment.HEADLAMP_CONFIG_WATCH_PLUGINS_CHANGES).toBe('false');
    expect(result.environment.HEADLAMP_CONFIG_LOG_LEVEL).toBeUndefined();
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        { key: 'backend.log-level', source: 'command-line' },
        { key: 'backend.cache-enabled', source: 'environment' },
        { key: 'backend.watch-plugins-changes', source: 'windows-registry' },
        { key: 'backend.pod-debug-image', source: 'default' },
      ])
    );
  });

  it('treats a negated boolean command line option as an explicit override', () => {
    const result = applyManagedBackendPolicy(
      {
        source: 'managed-file',
        backend: { 'cache-enabled': true },
      },
      {},
      ['--no-cache-enabled']
    );

    expect(result.environment.HEADLAMP_CONFIG_CACHE_ENABLED).toBeUndefined();
    expect(result.diagnostics).toContainEqual({
      key: 'backend.cache-enabled',
      source: 'command-line',
    });
  });

  it('spawns the backend with every parsed backend option above managed policy', () => {
    const spawn = testRunner.fn(() => ({ pid: 42 } as any));
    const launch = spawnBackendWithManagedPolicy(
      spawn,
      '/bundle/headlamp-server',
      ['--port=4466'],
      {
        'cache-enabled': false,
        'default-dark-theme': 'dark',
        'default-light-theme': 'light',
        'force-theme': 'branded',
        'log-level': 'debug',
        'node-shell-image': 'registry.example/shell:test',
        'node-shell-namespace': 'tools',
        'pod-debug-image': 'registry.example/debug:test',
        'watch-plugins-changes': true,
      },
      {
        source: 'windows-registry',
        backend: {
          'cache-enabled': true,
          'default-dark-theme': 'managed-dark',
          'default-light-theme': 'managed-light',
          'force-theme': 'managed',
          'log-level': 'warn',
          'node-shell-image': 'registry.example/shell:managed',
          'node-shell-namespace': 'managed-tools',
          'pod-debug-image': 'registry.example/debug:managed',
          'watch-plugins-changes': false,
        },
      },
      { PATH: '/trusted/bin' }
    );

    expect(spawn).toHaveBeenCalledWith(
      '/bundle/headlamp-server',
      [
        '--port=4466',
        '--cache-enabled=false',
        '--default-dark-theme=dark',
        '--default-light-theme=light',
        '--force-theme=branded',
        '--log-level=debug',
        '--node-shell-image=registry.example/shell:test',
        '--node-shell-namespace=tools',
        '--pod-debug-image=registry.example/debug:test',
        '--watch-plugins-changes=true',
      ],
      expect.objectContaining({
        detached: true,
        windowsHide: true,
        env: {
          PATH: '/trusted/bin',
          GOGC: '25',
        },
      })
    );
    expect(launch.commandLine).toContain('--force-theme=branded');
    expect(launch.diagnostics.filter(item => item.key.startsWith('backend.'))).toEqual(
      expect.arrayContaining([
        { key: 'backend.cache-enabled', source: 'command-line' },
        { key: 'backend.log-level', source: 'command-line' },
        { key: 'backend.node-shell-image', source: 'command-line' },
        { key: 'backend.watch-plugins-changes', source: 'command-line' },
      ])
    );
  });

  it('ignores backend options outside the allowlist or with the wrong type', async () => {
    const result = applyManagedBackendPolicy(
      {
        source: 'managed-file',
        backend: {
          'listen-addr': '0.0.0.0',
          'cache-enabled': 'yes',
          'log-level': 'info',
          'node-shell-image': 'corp/shell:1',
        },
      },
      {
        HEADLAMP_CONFIG_SETTINGS: '/tmp/user-injected-settings.json',
        HEADLAMP_CONFIG_settings: '/tmp/lower-injected-settings.json',
        HEADLAMP_CONFIG_Settings: '/tmp/mixed-injected-settings.json',
        HEADLAMP_CONFIG_log_level: 'debug',
        headlamp_config_node_shell_image: 'ignored-lowercase-prefix',
      },
      []
    );

    expect(result.environment).toEqual({
      HEADLAMP_CONFIG_log_level: 'debug',
      HEADLAMP_CONFIG_NODE_SHELL_IMAGE: 'corp/shell:1',
    });
    expect(result.diagnostics).toContainEqual({
      key: 'backend.log-level',
      source: 'environment',
    });
    expect(result.diagnostics).toContainEqual({
      key: 'backend.node-shell-image',
      source: 'managed-file',
    });
  });

  it('uses the last value when a string backend option is repeated on the command line', () => {
    const spawn = testRunner.fn(() => ({ pid: 7 } as any));
    const launch = spawnBackendWithManagedPolicy(
      spawn,
      '/bundle/headlamp-server',
      [],
      { 'log-level': ['warn', 'debug'] as any },
      { source: 'managed-file', backend: { 'log-level': 'info' } },
      { HEADLAMP_CONFIG_SETTINGS: '/tmp/user-injected.json' }
    );

    expect(launch.commandLine).toEqual(['--log-level=debug']);
    const spawnCalls = spawn.mock.calls as unknown as Array<
      [string, string[], { env: NodeJS.ProcessEnv }]
    >;
    expect(spawnCalls[0]?.[2].env.HEADLAMP_CONFIG_SETTINGS).toBeUndefined();
  });

  it('treats a null backend policy as empty', async () => {
    const directory = temporaryDirectory();
    const filename = path.join(directory, 'policy.json');
    fs.writeFileSync(filename, '{"backend":null}');

    const policy = await loadManagedPolicy({
      platform: 'linux',
      env: { HEADLAMP_ADMIN_SETTINGS: filename },
      userDataPath: directory,
    });

    expect(policy.backend).toEqual({});
    expect(() => applyManagedBackendPolicy(policy, {}, [])).not.toThrow();
  });

  it('rejects malformed Windows helper output and invalid policy fields', async () => {
    for (const stdout of [
      'not-json',
      '[]',
      '{"found":true}',
      '{"found":true,"rawPolicy":42}',
      '{"found":true,"rawPolicy":"[]"}',
    ]) {
      await expect(
        loadManagedPolicy({
          platform: 'win32',
          env: {},
          userDataPath: temporaryDirectory(),
          run: testRunner.fn(async () => commandResult(stdout)) as any,
        })
      ).rejects.toThrow();
    }
  });

  it('decodes supported Windows helper output encodings', async () => {
    const policyJson = '{"backend":{"log-level":"warn"}}';
    const helperJson = JSON.stringify({
      programData: String.raw`D:\ProgramData`,
      found: true,
      rawPolicy: policyJson,
    });
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(helperJson, 'utf16le')]);
    const utf16be = Buffer.from([0xfe, 0xff, ...Buffer.from(helperJson, 'utf16le').swap16()]);
    const inferredLe = Buffer.from(helperJson, 'utf16le');
    const inferredBe = Buffer.from(helperJson, 'utf16le').swap16();

    for (const stdout of [utf16le, utf16be, inferredLe, inferredBe, `\uFEFF${helperJson}`]) {
      const policy = await loadManagedPolicy({
        platform: 'win32',
        env: {},
        userDataPath: temporaryDirectory(),
        run: testRunner.fn(async () => commandResult(stdout)) as any,
      });
      expect(policy.backend).toEqual({ 'log-level': 'warn' });
    }
  });

  it('covers macOS plist string and entity error boundaries', async () => {
    const emptyFilename = macOSManagedPreference('placeholder');
    await expect(
      loadManagedPolicy({
        platform: 'darwin',
        userDataPath: temporaryDirectory(),
        run: testRunner.fn(async () =>
          commandResult('<plist><dict><dict/><key>PolicyJSON</key><string/></dict></plist>')
        ) as any,
        macosManagedPreferencePaths: [emptyFilename],
      })
    ).rejects.toThrow(/must contain a JSON object/);

    const nonStringFilename = macOSManagedPreference('placeholder');
    await expect(
      loadManagedPolicy({
        platform: 'darwin',
        userDataPath: temporaryDirectory(),
        run: testRunner.fn(async () =>
          commandResult('<plist><dict><key>PolicyJSON</key><true/></dict></plist>')
        ) as any,
        macosManagedPreferencePaths: [nonStringFilename],
      })
    ).rejects.toThrow(/must be a string preference value/);

    const entityFilename = macOSManagedPreference('placeholder');
    const policy = await loadManagedPolicy({
      platform: 'darwin',
      userDataPath: temporaryDirectory(),
      run: testRunner.fn(async () =>
        commandResult(
          '<plist><dict><key>PolicyJSON</key><string>{"backend":{"log-level":"&#100;&#x65;&#98;ug&amp;&apos;\\&quot;&lt;&gt;"}}</string></dict></plist>'
        )
      ) as any,
      macosManagedPreferencePaths: [entityFilename],
    });
    expect(policy.backend).toEqual({ 'log-level': `debug&'"<>` });
  });

  it('skips non-directory macOS policy paths and invalid plist documents', async () => {
    testRunner.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
    });
    await expect(
      loadManagedPolicy({
        platform: 'darwin',
        userDataPath: temporaryDirectory(),
        run: testRunner.fn() as any,
        macosManagedPreferencePaths: ['/missing/policy.plist'],
      })
    ).resolves.toEqual({ backend: {} });

    testRunner.restoreAllMocks();
    const filename = macOSManagedPreference('placeholder');
    await expect(
      loadManagedPolicy({
        platform: 'darwin',
        userDataPath: temporaryDirectory(),
        run: testRunner.fn(async () => commandResult('not a plist')) as any,
        macosManagedPreferencePaths: [filename],
      })
    ).rejects.toThrow(/could not be parsed/);
  });

  it('uses the trusted default for malformed ProgramData helper output', async () => {
    const readPaths: string[] = [];
    testRunner.spyOn(fs, 'readFileSync').mockImplementation(filename => {
      readPaths.push(String(filename));
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    await loadManagedPolicy({
      platform: 'win32',
      env: {},
      userDataPath: temporaryDirectory(),
      run: windowsHelperRun({
        found: false,
        programData: '%ProgramData%',
      }),
    });

    expect(readPaths).toContain(String.raw`C:\ProgramData\Headlamp\settings.json`);
    expect(readPaths).not.toContain('%ProgramData%\\Headlamp\\settings.json');
  });
});
