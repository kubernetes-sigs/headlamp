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

import type { ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createConnectionMock, createServerMock, execFileMock, probedPorts, spawnMock, statMock } =
  vi.hoisted(() => ({
    createConnectionMock: vi.fn(),
    createServerMock: vi.fn(),
    execFileMock: vi.fn(),
    probedPorts: [] as number[],
    spawnMock: vi.fn(),
    statMock: vi.fn(),
  }));
const PROXY_CAPABILITY = '0123456789abcdef0123456789abcdef';
const createdProxyChildren: ChildProcessWithoutNullStreams[] = [];

vi.mock('child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: execFileMock,
  spawn: spawnMock,
}));

vi.mock('net', () => ({ createConnection: createConnectionMock, createServer: createServerMock }));
vi.mock('fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('fs/promises')>()),
  stat: statMock,
}));

beforeEach(() => {
  statMock.mockReset().mockResolvedValue({ isFile: () => true });
});

import {
  buildProxySpawnSpec,
  killAllProxies,
  ManagedProxyProvider,
  sanitizeProxyEnvironment,
  setupManagedProxyHandler,
  StartProxyResult,
} from './proxies';

/** Runs an operation with a temporary process platform value. */
async function withPlatform(platform: NodeJS.Platform, operation: () => Promise<void> | void) {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    await operation();
  } finally {
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  }
}

/** Creates a controllable child process stand-in. */
function proxyChild(pid = 4242, autoClose = true): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdout = new EventEmitter() as ChildProcessWithoutNullStreams['stdout'];
  child.stderr = new EventEmitter() as ChildProcessWithoutNullStreams['stderr'];
  child.stdin = new EventEmitter() as ChildProcessWithoutNullStreams['stdin'];
  Object.defineProperty(child, 'pid', { value: pid, configurable: true });
  Object.defineProperty(child, 'exitCode', { value: null, writable: true, configurable: true });
  Object.defineProperty(child, 'signalCode', { value: null, configurable: true });
  let closeScheduled = false;
  child.on('exit', (code, signal) => {
    if (code !== null) {
      Object.defineProperty(child, 'exitCode', { value: code, configurable: true });
    }
    if (signal !== null) {
      Object.defineProperty(child, 'signalCode', { value: signal, configurable: true });
    }
    if (autoClose && !closeScheduled) {
      closeScheduled = true;
      void Promise.resolve().then(() => child.emit('close', code, signal));
    }
  });
  child.kill = vi.fn();
  createdProxyChildren.push(child);
  return child;
}

/** Creates a controllable local port probe. */
function portProbe(available = true) {
  const server = new EventEmitter() as any;
  server.listen = vi.fn((options: { port: number }, callback: () => void) => {
    probedPorts.push(options.port);
    queueMicrotask(() =>
      available
        ? callback()
        : server.emit('error', Object.assign(new Error('in use'), { code: 'EADDRINUSE' }))
    );
    return server;
  });
  server.close = vi.fn((callback?: () => void) => {
    callback?.();
    return server;
  });
  return server;
}

/** Creates an IPC mock that rejects duplicate handlers like Electron. */
function ipcMainMock() {
  const handlers = new Map<string, (...args: any[]) => Promise<StartProxyResult>>();
  const ipcMain = {
    handle: vi.fn((channel: string, handler: (...args: any[]) => Promise<StartProxyResult>) => {
      if (handlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => handlers.delete(channel)),
  } as unknown as Electron.IpcMain;
  return { handlers, ipcMain };
}

/** Returns a valid proxy request. */
function proxyRequest(cluster: string, capabilitySecret = PROXY_CAPABILITY) {
  return {
    cluster,
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroup: 'valid-rg',
    capabilitySecret,
  };
}

describe('buildProxySpawnSpec', () => {
  it('removes quoted Windows plugin paths before executable lookup', async () => {
    await withPlatform('win32', () => {
      expect(
        sanitizeProxyEnvironment(
          {
            Path: 'C:\\unsafe',
            PATH: '"C:\\Headlamp\\user-plugins\\evil\\bin";"";"C:\\Program Files\\Azure\\bin"',
          },
          'C:\\Headlamp\\user-plugins'
        )
      ).toEqual({ PATH: 'C:\\Program Files\\Azure\\bin' });
    });
  });

  it('removes user-plugin executables from the proxy PATH', () => {
    const userPlugins = path.join(tmpdir(), 'Headlamp', 'user-plugins');
    const systemBin = path.join(tmpdir(), 'system-bin');
    const bundledBin = path.join(tmpdir(), 'Headlamp', '.plugins', 'aks-desktop', 'bin');
    const userMinikubeBin = path.join(userPlugins, 'headlamp_minikube', 'bin');

    const environment = sanitizeProxyEnvironment(
      {
        HOME: path.join(tmpdir(), 'home'),
        PATH: [userMinikubeBin, '', bundledBin, systemBin, ''].join(path.delimiter),
      },
      userPlugins
    );

    expect(environment.HOME).toBe(path.join(tmpdir(), 'home'));
    expect(environment.PATH).toBe([bundledBin, systemBin].join(path.delimiter));
  });

  it('runs az directly without a shell on POSIX', async () => {
    const spec = await buildProxySpawnSpec(proxyRequest('cluster-a'), 47011, 'linux');

    expect(spec).toEqual({
      command: 'az',
      args: [
        'connectedk8s',
        'proxy',
        '--subscription',
        '00000000-0000-0000-0000-000000000000',
        '--resource-group',
        'valid-rg',
        '--name',
        'cluster-a',
        '--port',
        '47011',
      ],
      options: { detached: true, shell: false, windowsHide: true },
    });
  });

  it('uses an exact Windows Azure CLI path with delayed expansion disabled', async () => {
    const spec = await buildProxySpawnSpec(
      { ...proxyRequest('cluster-a'), resourceGroup: 'rg(prod)' },
      47011,
      'win32',
      'C:\\Windows\\cmd.exe',
      { PATH: 'C:\\Program Files\\Azure\\bin' }
    );

    expect(spec).toEqual({
      command: 'C:\\Windows\\cmd.exe',
      args: [
        '/d',
        '/s',
        '/v:off',
        '/c',
        '""C:\\Program Files\\Azure\\bin\\az.cmd" connectedk8s proxy --subscription "00000000-0000-0000-0000-000000000000" --resource-group "rg(prod)" --name "cluster-a" --port "47011""',
      ],
      options: {
        detached: false,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
      },
    });
  });

  it('resolves Windows Azure CLI only from the provided search path', async () => {
    statMock.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const spec = await buildProxySpawnSpec(
      proxyRequest('cluster-a'),
      47011,
      'win32',
      'C:\\Windows\\cmd.exe',
      { PATH: 'C:\\missing;C:\\trusted' }
    );
    expect(statMock.mock.calls).toEqual([['C:\\missing\\az.cmd'], ['C:\\trusted\\az.cmd']]);
    expect(spec.args.at(-1)).toMatch(/^""C:\\trusted\\az\.cmd" /);
  });

  it('rejects Windows executable paths that cmd.exe would expand', async () => {
    await expect(
      buildProxySpawnSpec(proxyRequest('cluster-a'), 47011, 'win32', 'C:\\Windows\\cmd.exe', {
        PATH: 'C:\\%UNTRUSTED%\\bin',
      })
    ).rejects.toThrow('unsafe Windows characters');
  });

  it.runIf(process.platform === 'win32')('executes a real .cmd entry point', async () => {
    const { spawn: actualSpawn } = await vi.importActual<typeof import('child_process')>(
      'child_process'
    );
    const { stat } = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    statMock.mockImplementation(stat);
    const directory = await mkdtemp(path.join(tmpdir(), 'headlamp Azure CLI '));
    const untrustedDirectory = await mkdtemp(path.join(tmpdir(), 'headlamp-untrusted-cwd-'));
    await writeFile(path.join(directory, 'az.cmd'), '@echo off\r\necho %*\r\n');
    await writeFile(path.join(untrustedDirectory, 'az.cmd'), '@echo UNTRUSTED\r\n');
    const spec = await buildProxySpawnSpec(
      {
        ...proxyRequest('cluster-a'),
        resourceGroup: 'rg(prod)',
      },
      47011,
      'win32',
      path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
      { PATH: directory }
    );

    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = actualSpawn(spec.command, spec.args, {
          ...spec.options,
          cwd: untrustedDirectory,
          env: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}` },
        });
        let output = '';
        child.stdout?.on('data', data => (output += data.toString()));
        child.once('error', reject);
        child.once('exit', code =>
          code === 0 ? resolve(output) : reject(new Error(`exit ${code}`))
        );
      });

      expect(stdout).toContain('connectedk8s proxy');
      expect(stdout).toContain('--name "cluster-a"');
      expect(stdout).toContain('--resource-group "rg(prod)"');
      expect(stdout).not.toContain('--client-proxy-port');
      expect(stdout).not.toContain('UNTRUSTED');
      expect(stdout).toContain('--port "47011"');
    } finally {
      await Promise.all([
        rm(directory, { recursive: true, force: true }),
        rm(untrustedDirectory, { recursive: true, force: true }),
      ]);
    }
  });
});

describe('cluster proxy handler', () => {
  beforeEach(() => {
    probedPorts.length = 0;
    createConnectionMock.mockReset();
    createConnectionMock.mockImplementation(() => {
      const socket = new EventEmitter();
      (socket as any).destroy = vi.fn();
      queueMicrotask(() => socket.emit('connect'));
      return socket;
    });
    createServerMock.mockReset();
    createServerMock.mockImplementation(() => portProbe());
    execFileMock.mockReset();
    execFileMock.mockImplementation((_command, args, _options, callback) => {
      const script = args.at(-1);
      if (script.includes('-LocalPort')) {
        callback(
          null,
          JSON.stringify({
            pid: 9001,
            creationDate: '2026-08-01T00:00:00.000000+00:00',
            executablePath: 'C:\\Program Files\\AzureConnectedMachineAgent\\ArcProxy.exe',
            launcherCreationDate: '2026-08-01T00:00:00.000000+00:00',
            launcherExecutablePath: 'C:\\Windows\\System32\\cmd.exe',
          }),
          ''
        );
        return;
      }
      const launcherPid = /ProcessId = (\d+)/.exec(script)?.[1];
      const launcher = createdProxyChildren.find(child => String(child.pid) === launcherPid);
      if (launcher && (launcher.exitCode !== null || launcher.signalCode !== null)) {
        callback(null, '', '');
        return;
      }
      callback(
        null,
        JSON.stringify({
          pid: launcherPid ? Number(launcherPid) : 9001,
          creationDate: '2026-08-01T00:00:00.000000+00:00',
          executablePath: launcher
            ? 'C:\\Windows\\System32\\cmd.exe'
            : 'C:\\Program Files\\AzureConnectedMachineAgent\\ArcProxy.exe',
        }),
        ''
      );
    });
    spawnMock.mockReset();
    spawnMock.mockReturnValue(proxyChild());
  });

  afterEach(async () => {
    vi.spyOn(process, 'kill').mockReturnValue(true);
    const cleanup = killAllProxies();
    for (const child of createdProxyChildren) {
      child.emit('exit', null, 'SIGKILL');
    }
    await cleanup;
    createdProxyChildren.length = 0;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('runs provider-specific SSH bastion proxy behavior', async () => {
    type SshBastionTarget = {
      cluster: string;
      bastion: string;
      kubeconfig: string;
    };
    const waitUntilReady = vi.fn(async ({ localPort }: { localPort: number }) => ({
      success: true,
      endpoint: { host: '127.0.0.1' as const, port: localPort },
    }));
    const provider: ManagedProxyProvider<SshBastionTarget> = {
      id: 'ssh-bastion-kubectl-proxy',
      validateRequest: request => {
        const data = request as SshBastionTarget;
        return { target: data };
      },
      targetKey: target => JSON.stringify([target.bastion, target.kubeconfig, target.cluster]),
      buildSpawnSpec: (target, port) => ({
        command: 'ssh',
        args: [
          '-T',
          '-o',
          'BatchMode=yes',
          '-o',
          'ExitOnForwardFailure=yes',
          '-L',
          `127.0.0.1:${port}:127.0.0.1:${port}`,
          target.bastion,
          'kubectl',
          '--kubeconfig',
          target.kubeconfig,
          '--context',
          target.cluster,
          'proxy',
          '--address=127.0.0.1',
          `--port=${port}`,
        ],
        options: { detached: true, shell: false },
      }),
      waitUntilReady,
    };
    const { handlers, ipcMain } = ipcMainMock();
    setupManagedProxyHandler(
      ipcMain,
      'start-ssh-bastion-proxy',
      PROXY_CAPABILITY,
      provider,
      async () => ({ PATH: '/test/bin' })
    );

    await expect(
      handlers.get('start-ssh-bastion-proxy')!({} as Electron.IpcMainInvokeEvent, {
        cluster: 'remote-cluster',
        bastion: 'operator@bastion.example.com',
        kubeconfig: '~/.kube/config',
        capabilitySecret: PROXY_CAPABILITY,
      })
    ).resolves.toEqual({
      success: true,
      endpoint: { host: '127.0.0.1', port: 47011 },
    });

    expect(spawnMock).toHaveBeenCalledWith(
      'ssh',
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ExitOnForwardFailure=yes',
        '-L',
        '127.0.0.1:47011:127.0.0.1:47011',
        'operator@bastion.example.com',
        'kubectl',
        '--kubeconfig',
        '~/.kube/config',
        '--context',
        'remote-cluster',
        'proxy',
        '--address=127.0.0.1',
        '--port=47011',
      ],
      expect.objectContaining({ detached: true, shell: false })
    );
    expect(waitUntilReady).toHaveBeenCalledWith(
      expect.objectContaining({ localPort: 47011, timeoutMs: 30_000 })
    );

    await expect(
      handlers.get('start-ssh-bastion-proxy')!({} as Electron.IpcMainInvokeEvent, {
        cluster: 'remote-cluster',
        bastion: 'operator@bastion.example.com',
        kubeconfig: '~/.kube/config',
        capabilitySecret: PROXY_CAPABILITY,
      })
    ).resolves.toEqual({
      success: true,
      endpoint: { host: '127.0.0.1', port: 47011 },
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(waitUntilReady).toHaveBeenCalledTimes(1);
  });

  it('contains provider readiness errors and terminates the process', async () => {
    await withPlatform('linux', async () => {
      const child = proxyChild(1111);
      spawnMock.mockReturnValue(child);
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
      let rejectReadiness!: (error: Error) => void;
      const provider: ManagedProxyProvider<{ cluster: string }> = {
        id: 'ssh-bastion-kubectl-proxy',
        validateRequest: request => ({ target: request as { cluster: string } }),
        targetKey: target => target.cluster,
        buildSpawnSpec: () => ({
          command: 'ssh',
          args: [],
          options: { detached: true, shell: false },
        }),
        waitUntilReady: () =>
          new Promise((_resolve, reject) => {
            rejectReadiness = reject;
          }),
      };
      const { handlers, ipcMain } = ipcMainMock();
      setupManagedProxyHandler(
        ipcMain,
        'start-ssh-bastion-proxy',
        PROXY_CAPABILITY,
        provider,
        async () => ({ PATH: '/test/bin' })
      );

      const result = handlers.get('start-ssh-bastion-proxy')!({} as Electron.IpcMainInvokeEvent, {
        cluster: 'remote-cluster',
        capabilitySecret: PROXY_CAPABILITY,
      });
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stderr.emit('data', 'bastion connection refused');
      rejectReadiness(new Error('SSH readiness probe failed'));
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-1111, 'SIGKILL'));
      child.emit('exit', null, 'SIGKILL');

      await expect(result).resolves.toEqual({
        success: false,
        error:
          'Cluster proxy readiness failed: SSH readiness probe failed\n' +
          'bastion connection refused',
      });
    });
  });

  it('does not reuse an unready provider child after failed cleanup', async () => {
    await withPlatform('linux', async () => {
      const child = proxyChild(1111);
      spawnMock.mockReturnValue(child);
      const killError = Object.assign(new Error('not permitted'), { code: 'EPERM' });
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw killError;
      });
      const provider: ManagedProxyProvider<{ cluster: string }> = {
        id: 'ssh-bastion-kubectl-proxy',
        validateRequest: request => ({ target: request as { cluster: string } }),
        targetKey: target => target.cluster,
        buildSpawnSpec: () => ({
          command: 'ssh',
          args: [],
          options: { detached: true, shell: false },
        }),
        waitUntilReady: async () => ({ success: false, error: 'SSH proxy is not ready.' }),
      };
      const { handlers, ipcMain } = ipcMainMock();
      setupManagedProxyHandler(
        ipcMain,
        'start-ssh-bastion-proxy',
        PROXY_CAPABILITY,
        provider,
        async () => ({ PATH: '/test/bin' })
      );
      const request = {
        cluster: 'remote-cluster',
        capabilitySecret: PROXY_CAPABILITY,
      };

      await expect(
        handlers.get('start-ssh-bastion-proxy')!({} as Electron.IpcMainInvokeEvent, request)
      ).resolves.toEqual({ success: false, error: 'SSH proxy is not ready.' });
      await expect(
        handlers.get('start-ssh-bastion-proxy')!({} as Electron.IpcMainInvokeEvent, request)
      ).resolves.toEqual({
        success: false,
        error: 'The previous cluster proxy could not be terminated.',
      });
      expect(kill).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      child.emit('exit', null, 'SIGKILL');
    });
  });

  it('rejects a provider validation result without a target', async () => {
    const provider: ManagedProxyProvider<{ cluster: string }> = {
      id: 'invalid-provider',
      validateRequest: () => ({}),
      targetKey: target => target.cluster,
      buildSpawnSpec: vi.fn(),
      waitUntilReady: vi.fn(),
    };
    const { handlers, ipcMain } = ipcMainMock();
    setupManagedProxyHandler(
      ipcMain,
      'start-invalid-proxy',
      PROXY_CAPABILITY,
      provider,
      async () => ({ PATH: '/test/bin' })
    );

    await expect(
      handlers.get('start-invalid-proxy')!({} as Electron.IpcMainInvokeEvent, {
        capabilitySecret: PROXY_CAPABILITY,
      })
    ).resolves.toEqual({
      success: false,
      error: 'Cluster proxy target is invalid.',
    });
    expect(provider.buildSpawnSpec).not.toHaveBeenCalled();
    expect(provider.waitUntilReady).not.toHaveBeenCalled();
  });
});
