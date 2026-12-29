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

import * as __rstestActual0 from 'fs/promises' with { rstest: 'importActual' };
import * as __rstestActual1 from 'child_process' with { rstest: 'importActual' };
import type { ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

import { runInNewContext } from 'vm';

const { createConnectionMock, createServerMock, execFileMock, probedPorts, spawnMock, statMock } =
  rstest.hoisted(() => ({
    createConnectionMock: testRunner.fn(),
    createServerMock: testRunner.fn(),
    execFileMock: testRunner.fn(),
    probedPorts: [] as number[],
    spawnMock: testRunner.fn(),
    statMock: testRunner.fn(),
  }));
const PROXY_CAPABILITY = '0123456789abcdef0123456789abcdef';
const createdProxyChildren: ChildProcessWithoutNullStreams[] = [];

rstest.mock('child_process', () => ({
  ...(__rstestActual1),
  execFile: execFileMock,
  spawn: spawnMock,
}));

rstest.mock('net', () => ({ createConnection: createConnectionMock, createServer: createServerMock }));
rstest.mock('fs/promises', () => ({
  ...(__rstestActual0),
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
  setupProxyHandlers,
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
  child.kill = testRunner.fn();
  createdProxyChildren.push(child);
  return child;
}

/** Creates a controllable local port probe. */
function portProbe(available = true) {
  const server = new EventEmitter() as any;
  server.listen = testRunner.fn((options: { port: number }, callback: () => void) => {
    probedPorts.push(options.port);
    queueMicrotask(() =>
      available
        ? callback()
        : server.emit('error', Object.assign(new Error('in use'), { code: 'EADDRINUSE' }))
    );
    return server;
  });
  server.close = testRunner.fn((callback?: () => void) => {
    callback?.();
    return server;
  });
  return server;
}

/** Registers proxy handlers and returns the start handler. */
function startHandler(capabilitySecret = PROXY_CAPABILITY) {
  const handlers: Record<string, (...args: any[]) => Promise<StartProxyResult>> = {};
  const ipcMain = {
    removeHandler: testRunner.fn((channel: string) => delete handlers[channel]),
    handle: (channel: string, handler: (...args: any[]) => Promise<StartProxyResult>) => {
      handlers[channel] = handler;
    },
  } as unknown as Electron.IpcMain;
  setupProxyHandlers({ id: 1 } as Electron.BrowserWindow, ipcMain, capabilitySecret, async () => ({
    PATH: '/test/bin',
  }));
  return handlers['start-cluster-proxy'];
}

/** Creates an IPC mock that rejects duplicate handlers like Electron. */
function ipcMainMock() {
  const handlers = new Map<string, (...args: any[]) => Promise<StartProxyResult>>();
  const ipcMain = {
    handle: testRunner.fn((channel: string, handler: (...args: any[]) => Promise<StartProxyResult>) => {
      if (handlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      handlers.set(channel, handler);
    }),
    removeHandler: testRunner.fn((channel: string) => handlers.delete(channel)),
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

/** Runs the generated POSIX supervisor with controllable child and ps processes. */
async function posixSupervisor() {
  let script!: string;
  await withPlatform('linux', async () => {
    const launcher = proxyChild();
    spawnMock.mockReturnValue(launcher);
    const start = startHandler();
    const result = start({}, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
    script = spawnMock.mock.calls[0][1][1] as string;
    launcher.stdout.emit('data', 'Start sending kubectl requests');
    await expect(result).resolves.toEqual({ success: true });
  });

  const child = Object.assign(new EventEmitter(), {
    stdout: { pipe: testRunner.fn() },
    stderr: { pipe: testRunner.fn() },
  });
  const supervisorProcess = {
    argv: ['node', 'az', 'connectedk8s', 'proxy'],
    pid: 100,
    stdout: {},
    stderr: { write: testRunner.fn() },
    exit: testRunner.fn(),
  };
  const spawn = testRunner.fn(() => child);
  const probe = { pid: 9001 };
  const execFile = testRunner.fn(
    (
      command: string,
      args: string[],
      options: { timeout: number },
      callback: (error: Error | null, output: string) => void
    ) => {
      void [command, args, options, callback];
      return probe;
    }
  );
  const interval = {};
  let intervalCallback!: () => void;
  let active = true;
  const clearInterval = testRunner.fn(() => (active = false));
  const setInterval = testRunner.fn((callback: () => void) => {
    intervalCallback = callback;
    return interval;
  });
  runInNewContext(script, {
    require: (module: string) => {
      expect(module).toBe('node:child_process');
      return { execFile, spawn };
    },
    process: supervisorProcess,
    setInterval,
    clearInterval,
  });
  return {
    child,
    execFile,
    spawn,
    supervisorProcess,
    clearInterval,
    interval,
    setInterval,
    tick: () => {
      if (active) intervalCallback();
    },
    respond: (error: Error | null, output = '') => execFile.mock.lastCall![3](error, output),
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
    const { spawn: actualSpawn } = await rstest.importActual<typeof import('child_process')>(
      'child_process'
    );
    const { stat } = await rstest.importActual<typeof import('fs/promises')>('fs/promises');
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
      (socket as any).destroy = testRunner.fn();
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
    testRunner.spyOn(process, 'kill').mockReturnValue(true);
    const cleanup = killAllProxies();
    for (const child of createdProxyChildren) {
      child.emit('exit', null, 'SIGKILL');
    }
    await cleanup;
    createdProxyChildren.length = 0;
    testRunner.unstubAllEnvs();
    testRunner.restoreAllMocks();
  });

  it('runs provider-specific SSH bastion proxy behavior', async () => {
    type SshBastionTarget = {
      cluster: string;
      bastion: string;
      kubeconfig: string;
    };
    const waitUntilReady = testRunner.fn(async ({ localPort }: { localPort: number }) => ({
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
      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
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
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stderr.emit('data', 'bastion connection refused');
      rejectReadiness(new Error('SSH readiness probe failed'));
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-1111, 'SIGKILL'));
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
      const kill = testRunner.spyOn(process, 'kill').mockImplementation(() => {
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
      buildSpawnSpec: testRunner.fn(),
      waitUntilReady: testRunner.fn(),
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

  it('rejects callers without the scoped capability', async () => {
    const start = startHandler();

    await expect(
      start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a', 'invalid-capability'))
    ).resolves.toEqual({
      success: false,
      error: 'Cluster proxy capability is invalid.',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('rejects a revoked queued caller without retiring the current proxy', async () => {
    const { handlers, ipcMain } = ipcMainMock();
    const child = proxyChild();
    spawnMock.mockReturnValue(child);
    const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
    let queuedCallerAllowed = true;
    setupProxyHandlers(
      { id: 1 } as Electron.BrowserWindow,
      ipcMain,
      PROXY_CAPABILITY,
      async () => ({ PATH: '/test/bin' }),
      event => event.sender.id === 1 || queuedCallerAllowed
    );
    const start = handlers.get('start-cluster-proxy')!;
    const first = start({ sender: { id: 1 } }, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    const queued = start(
      { sender: { id: 2 } },
      { ...proxyRequest('cluster-a'), resourceGroup: 'replacement-rg' }
    );
    queuedCallerAllowed = false;
    child.stdout.emit('data', 'Start sending kubectl requests');
    await expect(first).resolves.toEqual({ success: true });
    await expect(queued).resolves.toEqual({
      success: false,
      error: 'Cluster proxy caller is invalid.',
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
  });

  it('rechecks the original capability after environment resolution', async () => {
    const { handlers, ipcMain } = ipcMainMock();
    let capability = PROXY_CAPABILITY;
    let resolveEnvironment!: (environment: NodeJS.ProcessEnv) => void;
    const environment = testRunner.fn(
      () => new Promise<NodeJS.ProcessEnv>(resolve => (resolveEnvironment = resolve))
    );
    setupProxyHandlers({ id: 1 } as Electron.BrowserWindow, ipcMain, () => capability, environment);
    const request = proxyRequest('cluster-a');
    const result = handlers.get('start-cluster-proxy')!({}, request);
    await testRunner.waitFor(() => expect(environment).toHaveBeenCalledOnce());
    capability = 'replacement-capability';
    request.capabilitySecret = capability;
    resolveEnvironment({ PATH: '/test/bin' });
    await expect(result).resolves.toEqual({
      success: false,
      error: 'Cluster proxy capability is invalid.',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not coalesce a newly authorized bearer with a revoked in-flight request', async () => {
    const { handlers, ipcMain } = ipcMainMock();
    let capability = PROXY_CAPABILITY;
    let resolveEnvironment!: (environment: NodeJS.ProcessEnv) => void;
    const environment = rs
      .fn<() => Promise<NodeJS.ProcessEnv>>()
      .mockImplementationOnce(() => new Promise(resolve => (resolveEnvironment = resolve)))
      .mockResolvedValue({ PATH: '/test/bin' });
    spawnMock.mockImplementation(() => {
      const child = proxyChild();
      setImmediate(() => child.stdout.emit('data', 'Start sending kubectl requests'));
      return child;
    });
    setupProxyHandlers({ id: 1 } as Electron.BrowserWindow, ipcMain, () => capability, environment);
    const start = handlers.get('start-cluster-proxy')!;
    const first = start({}, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(environment).toHaveBeenCalledOnce());
    capability = 'new-authorized-bearer';
    const second = start({}, proxyRequest('cluster-a', capability));
    resolveEnvironment({ PATH: '/test/bin' });
    await expect(first).resolves.toEqual({
      success: false,
      error: 'Cluster proxy capability is invalid.',
    });
    await expect(second).resolves.toEqual({ success: true });
    expect(environment).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenCalledOnce();
  });

  it.each([
    { ...proxyRequest('cluster;calc'), cluster: 'cluster;calc' },
    { ...proxyRequest('cluster-a'), subscriptionId: 'sub && calc' },
    { ...proxyRequest('cluster-a'), resourceGroup: 'rg | calc' },
    { ...proxyRequest('cluster-a'), cluster: ['cluster-a'] },
    {
      ...proxyRequest('cluster-a'),
      subscriptionId: ['00000000-0000-0000-0000-000000000000'],
    },
    { ...proxyRequest('cluster-a'), resourceGroup: ['valid-rg'] },
  ])('rejects an unsafe target before spawning', async request => {
    const start = startHandler();

    await expect(start({} as Electron.IpcMainInvokeEvent, request)).resolves.toEqual({
      success: false,
      error: 'Cluster proxy target is invalid.',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('rejects an incomplete target before spawning', async () => {
    const start = startHandler();

    await expect(
      start({} as Electron.IpcMainInvokeEvent, { capabilitySecret: PROXY_CAPABILITY })
    ).resolves.toEqual({
      success: false,
      error: 'Cluster proxy target is incomplete.',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('flushes Python readiness output without changing the shell environment', async () => {
    const child = proxyChild();
    spawnMock.mockReturnValue(child);
    const { handlers, ipcMain } = ipcMainMock();
    const environment = { PATH: '/test/bin', PYTHONUNBUFFERED: '0' };
    setupProxyHandlers(
      { id: 1 } as Electron.BrowserWindow,
      ipcMain,
      PROXY_CAPABILITY,
      async () => environment
    );

    const result = handlers.get('start-cluster-proxy')!(
      {} as Electron.IpcMainInvokeEvent,
      proxyRequest('cluster-a')
    );
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    child.stderr.emit('data', 'WARNING: kubeconfig permissions are 644.');
    child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
    await expect(result).resolves.toEqual({ success: true });
    expect(spawnMock.mock.calls[0][2].env).toEqual({
      PATH: '/test/bin',
      PYTHONUNBUFFERED: '1',
      ...(process.platform !== 'win32' ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    });
    expect(environment.PYTHONUNBUFFERED).toBe('0');
  });

  it('preserves POSIX supervisor exit errors and status codes', async () => {
    await withPlatform('linux', async () => {
      const child = proxyChild();
      spawnMock.mockReturnValue(child);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
      const supervisor = spawnMock.mock.calls[0][1][1] as string;
      expect(supervisor).toContain('process.stderr.write(String(error && error.stack');
      expect(supervisor).toContain('process.exit(childError ? 1 : childExitCode)');
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(result).resolves.toEqual({ success: true });
    });
  });

  it.each(['ENOENT', 'EACCES'])(
    'exits immediately with the child status when ps fails with %s',
    async code => {
      const supervisor = await posixSupervisor();
      expect(supervisor.spawn).toHaveBeenCalledWith('az', ['connectedk8s', 'proxy'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(supervisor.setInterval).toHaveBeenCalledWith(expect.any(Function), 100);
      supervisor.tick();
      expect(supervisor.execFile).not.toHaveBeenCalled();

      supervisor.child.emit('exit', 23, null);
      supervisor.tick();
      expect(supervisor.execFile).toHaveBeenCalledWith(
        'ps',
        ['-A', '-o', 'pgid=', '-o', 'pid='],
        { timeout: 1_000 },
        expect.any(Function)
      );
      supervisor.respond(Object.assign(new Error('ps unavailable'), { code }));

      expect(supervisor.clearInterval).toHaveBeenCalledExactlyOnceWith(supervisor.interval);
      expect(supervisor.supervisorProcess.exit).toHaveBeenCalledExactlyOnceWith(23);
      supervisor.tick();
      expect(supervisor.execFile).toHaveBeenCalledOnce();
    }
  );

  it('reports a child spawn failure and exits when ps is missing', async () => {
    const supervisor = await posixSupervisor();
    const childError = Object.assign(new Error('spawn az ENOENT'), { code: 'ENOENT' });
    supervisor.child.emit('error', childError);
    supervisor.child.emit('exit', 0, null);
    supervisor.tick();
    supervisor.respond(Object.assign(new Error('spawn ps ENOENT'), { code: 'ENOENT' }));

    expect(supervisor.supervisorProcess.stderr.write).toHaveBeenCalledExactlyOnceWith(
      `${childError.stack}\n`
    );
    expect(supervisor.clearInterval).toHaveBeenCalledExactlyOnceWith(supervisor.interval);
    expect(supervisor.supervisorProcess.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('bounds consecutive transient ps failures after the child exits', async () => {
    const supervisor = await posixSupervisor();
    supervisor.child.emit('exit', 42, null);
    for (let failure = 1; failure <= 3; failure++) {
      supervisor.tick();
      supervisor.tick();
      expect(supervisor.execFile).toHaveBeenCalledTimes(failure);
      supervisor.respond(new Error('ps failed'));
      if (failure < 3) {
        expect(supervisor.clearInterval).not.toHaveBeenCalled();
        expect(supervisor.supervisorProcess.exit).not.toHaveBeenCalled();
      }
    }

    expect(supervisor.clearInterval).toHaveBeenCalledExactlyOnceWith(supervisor.interval);
    expect(supervisor.supervisorProcess.exit).toHaveBeenCalledExactlyOnceWith(42);
    supervisor.tick();
    expect(supervisor.execFile).toHaveBeenCalledTimes(3);
  });

  it('retains cleanup ownership when valid ps probes still find group members', async () => {
    const supervisor = await posixSupervisor();
    supervisor.child.emit('exit', 0, null);
    supervisor.tick();
    supervisor.respond(new Error('temporary failure'));
    supervisor.tick();
    supervisor.respond(null, ' 100 100\n100 9001\n100 888\n200 777\n0 2\n');
    expect(supervisor.clearInterval).not.toHaveBeenCalled();
    expect(supervisor.supervisorProcess.exit).not.toHaveBeenCalled();

    for (let failure = 0; failure < 2; failure++) {
      supervisor.tick();
      supervisor.respond(new Error('temporary failure'));
    }
    expect(supervisor.clearInterval).not.toHaveBeenCalled();
    expect(supervisor.supervisorProcess.exit).not.toHaveBeenCalled();

    supervisor.tick();
    supervisor.respond(null, ' 100 100\n100 9001\n200 777\n0 2\n');
    expect(supervisor.clearInterval).toHaveBeenCalledExactlyOnceWith(supervisor.interval);
    expect(supervisor.supervisorProcess.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('bounds malformed ps output without mistaking it for an empty process group', async () => {
    const supervisor = await posixSupervisor();
    supervisor.child.emit('exit', null, 'SIGTERM');
    supervisor.tick();
    supervisor.respond(null, 'not process data');
    supervisor.tick();
    supervisor.respond(null, '100 100\n100 invalid');
    expect(supervisor.clearInterval).not.toHaveBeenCalled();
    supervisor.tick();
    supervisor.respond(null, '');

    expect(supervisor.clearInterval).toHaveBeenCalledExactlyOnceWith(supervisor.interval);
    expect(supervisor.supervisorProcess.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('handles synchronous ps failures without leaving the supervisor alive', async () => {
    const supervisor = await posixSupervisor();
    supervisor.child.emit('exit', 7, null);
    supervisor.execFile.mockImplementationOnce(() => {
      throw Object.assign(new Error('ps denied'), { code: 'EACCES' });
    });
    supervisor.tick();

    expect(supervisor.clearInterval).toHaveBeenCalledExactlyOnceWith(supervisor.interval);
    expect(supervisor.supervisorProcess.exit).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('rejects an empty proxy executable search path', async () => {
    const { handlers, ipcMain } = ipcMainMock();
    setupProxyHandlers(
      { id: 1 } as Electron.BrowserWindow,
      ipcMain,
      PROXY_CAPABILITY,
      async () => ({ PATH: '' })
    );

    await expect(
      handlers.get('start-cluster-proxy')!(
        {} as Electron.IpcMainInvokeEvent,
        proxyRequest('cluster-a')
      )
    ).resolves.toEqual({
      success: false,
      error: 'The cluster proxy executable search path is empty.',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('coalesces duplicate starts for the same cluster', async () => {
    const child = proxyChild();
    spawnMock.mockReturnValue(child);
    const start = startHandler();

    const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    const duplicate = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    await Promise.resolve();

    let settled = false;
    void first.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");

    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      { success: true },
      { success: true },
    ]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('does not coalesce a queued target across an intervening replacement', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      const replacementChild = proxyChild(2222);
      const finalChild = proxyChild(3333);
      spawnMock
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(replacementChild)
        .mockReturnValueOnce(finalChild);
      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();
      const targetA = proxyRequest('cluster-a');
      const targetB = { ...targetA, resourceGroup: 'replacement-rg' };

      const first = start({}, targetA);
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      const replacement = start({}, targetB);
      const final = start({}, targetA);
      const finalDuplicate = start({}, targetA);
      let finalSettled = false;
      void final.then(() => (finalSettled = true));
      await Promise.resolve();
      expect(finalSettled).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      firstChild.stdout.emit('data', 'Start sending kubectl requests');
      await expect(first).resolves.toEqual({ success: true });
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-1111, 'SIGKILL'));
      expect(finalSettled).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      firstChild.emit('exit', null, 'SIGKILL');
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      expect(spawnMock.mock.calls[1][1].join(' ')).toContain('replacement-rg');
      expect(finalSettled).toBe(false);

      replacementChild.stdout.emit('data', 'Start sending kubectl requests');
      await expect(replacement).resolves.toEqual({ success: true });
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-2222, 'SIGKILL'));
      expect(finalSettled).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      replacementChild.emit('exit', null, 'SIGKILL');
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(3));
      expect(spawnMock.mock.calls[2][1].join(' ')).toContain('valid-rg');
      finalChild.stdout.emit('data', 'Start sending kubectl requests');

      await expect(Promise.all([final, finalDuplicate])).resolves.toEqual([
        { success: true },
        { success: true },
      ]);
      expect(spawnMock).toHaveBeenCalledTimes(3);
    });
  });

  it('coalesces a queued replacement without an intervening target', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      const replacementChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(replacementChild);
      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();
      const targetA = proxyRequest('cluster-a');
      const targetB = { ...targetA, resourceGroup: 'replacement-rg' };

      const first = start({}, targetA);
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      const replacement = start({}, targetB);
      const duplicate = start({}, targetB);
      firstChild.stdout.emit('data', 'Start sending kubectl requests');
      await expect(first).resolves.toEqual({ success: true });
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-1111, 'SIGKILL'));
      firstChild.emit('exit', null, 'SIGKILL');
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      replacementChild.stdout.emit('data', 'Start sending kubectl requests');

      await expect(Promise.all([replacement, duplicate])).resolves.toEqual([
        { success: true },
        { success: true },
      ]);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });
  });

  it('replaces the proxy handler without bypassing an in-flight start', async () => {
    const { handlers, ipcMain } = ipcMainMock();
    const mainWindow = { id: 1 } as Electron.BrowserWindow;
    const environment = async () => ({ PATH: '/test/bin' });
    const firstChild = proxyChild(1111);
    const secondChild = proxyChild(2222);
    spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);

    expect(() =>
      setupProxyHandlers(mainWindow, ipcMain, PROXY_CAPABILITY, environment)
    ).not.toThrow();
    const first = handlers.get('start-cluster-proxy')!(
      {} as Electron.IpcMainInvokeEvent,
      proxyRequest('cluster-a', PROXY_CAPABILITY)
    );
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

    const replacementCapability = 'fedcba9876543210fedcba9876543210';
    expect(() =>
      setupProxyHandlers(mainWindow, ipcMain, replacementCapability, environment)
    ).not.toThrow();
    const second = handlers.get('start-cluster-proxy')!(
      {} as Electron.IpcMainInvokeEvent,
      proxyRequest('cluster-b', replacementCapability)
    );
    await Promise.resolve();
    expect(spawnMock).toHaveBeenCalledTimes(1);

    firstChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
    await expect(first).resolves.toEqual({ success: true });
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-b' context\n");
    await expect(second).resolves.toEqual({ success: true });

    expect(ipcMain.removeHandler).toHaveBeenCalledTimes(2);
    expect(handlers.has('start-cluster-proxy')).toBe(true);
  });

  it('drains proxy output for the child lifetime', async () => {
    const child = proxyChild();
    spawnMock.mockReturnValue(child);
    const start = startHandler();

    const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

    expect(child.stderr.listenerCount('data')).toBeGreaterThan(0);
    child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
    await expect(result).resolves.toEqual({ success: true });
    expect(child.stdout.listenerCount('data')).toBeGreaterThan(0);
  });

  it('recognizes readiness before truncating a long stdout chunk', async () => {
    const child = proxyChild();
    spawnMock.mockReturnValue(child);
    const start = startHandler();

    const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    child.stdout.emit(
      'data',
      `Start sending kubectl requests on 'cluster-a' context\n${'x'.repeat(300)}`
    );

    await expect(result).resolves.toEqual({ success: true });
  });

  it('serializes different clusters until the first proxy reports ready', async () => {
    const firstChild = proxyChild(1111);
    const secondChild = proxyChild(2222);
    spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
    const start = startHandler();

    const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    const second = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-b'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

    firstChild.stdout.emit('data', 'Start sending kub');
    firstChild.stdout.emit('data', "ectl requests on 'cluster-a' context\n");
    await expect(first).resolves.toEqual({ success: true });
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-b' context\n");
    await second;

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0][1].join(' ')).toContain('47011');
    expect(spawnMock.mock.calls[1][1].join(' ')).toContain('47013');
  });

  it('skips a proxy port pair occupied outside this module', async () => {
    createServerMock
      .mockImplementationOnce(() => portProbe(false))
      .mockImplementation(() => portProbe());
    const child = proxyChild();
    spawnMock.mockReturnValue(child);
    const start = startHandler();

    const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    expect(probedPorts).toEqual([47010, 47012, 47013]);
    expect(spawnMock.mock.calls[0][1].join(' ')).toContain('47013');
    child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
    await expect(result).resolves.toEqual({ success: true });
  });

  it('retires the previous same-name target before starting its replacement', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      const secondChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();

      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(first).resolves.toEqual({ success: true });

      const reconfigured = start({} as Electron.IpcMainInvokeEvent, {
        ...proxyRequest('cluster-a'),
        resourceGroup: 'different-rg',
      });
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-1111, 'SIGKILL'));
      expect(spawnMock).toHaveBeenCalledTimes(1);

      firstChild.emit('exit', null, 'SIGKILL');
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(reconfigured).resolves.toEqual({ success: true });

      const invocation = spawnMock.mock.calls[1][1].join(' ');
      expect(invocation).toContain('different-rg');
      expect(invocation).toContain('--port');
      expect(invocation).toContain('47011');
    });
  });

  it('returns a spawn failure and releases the queue', async () => {
    const failedChild = proxyChild();
    Object.defineProperty(failedChild, 'pid', { value: undefined, configurable: true });
    const secondChild = proxyChild(2222);
    spawnMock.mockReturnValueOnce(failedChild).mockReturnValueOnce(secondChild);
    const start = startHandler();

    const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    const second = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-b'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    failedChild.emit('error', new Error('spawn az ENOENT'));

    await expect(first).resolves.toEqual({ success: false, error: 'spawn az ENOENT' });
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-b' context\n");
    await expect(second).resolves.toEqual({ success: true });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('returns a failure when the proxy exits before reporting ready', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild();
      let launcherQueries = 0;
      execFileMock.mockImplementation((_command, _args, _options, callback) => {
        launcherQueries++;
        callback(
          null,
          launcherQueries === 1
            ? JSON.stringify({
                pid: 4242,
                creationDate: '2026-08-01T00:00:00.000000+00:00',
                executablePath: 'C:\\Windows\\System32\\cmd.exe',
              })
            : '',
          ''
        );
      });
      spawnMock.mockReturnValue(child);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      await testRunner.waitFor(() => expect(child.listenerCount('exit')).toBeGreaterThan(1));
      child.emit('exit', 1, null);

      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy exited before reporting readiness (code 1).',
      });
      expect(execFileMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  it.each([true, false])(
    'includes the final stderr tail when it arrives before exit: %s',
    async stderrBeforeExit => {
      await withPlatform('win32', async () => {
        const child = proxyChild(4242, false);
        let launcherQueries = 0;
        execFileMock.mockImplementation((_command, _args, _options, callback) => {
          launcherQueries++;
          callback(
            null,
            launcherQueries === 1
              ? JSON.stringify({
                  pid: 4242,
                  creationDate: '2026-08-01T00:00:00.000000+00:00',
                  executablePath: 'C:\\Windows\\System32\\cmd.exe',
                })
              : '',
            ''
          );
        });
        spawnMock.mockReturnValue(child);
        const start = startHandler();

        const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
        await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
        await testRunner.waitFor(() => expect(child.listenerCount('exit')).toBeGreaterThan(1));
        child.stderr.emit('data', 'x'.repeat(3000));
        if (stderrBeforeExit) child.stderr.emit('data', 'Azure CLI login required');
        child.emit('exit', 1, null);
        if (!stderrBeforeExit) {
          let settled = false;
          void result.then(() => (settled = true));
          await Promise.resolve();
          expect(settled).toBe(false);
          child.stderr.emit('data', 'Azure CLI login required');
        }
        child.emit('close', 1, null);

        const failure = await result;
        expect(failure.success).toBe(false);
        expect(failure.error).toContain(
          'Cluster proxy exited before reporting readiness (code 1).'
        );
        expect(failure.error).toContain('Azure CLI login required');
        expect(failure.error!.length).toBeLessThan(2300);
        expect(execFileMock).toHaveBeenCalledTimes(1);
        expect(spawnMock).toHaveBeenCalledTimes(1);
      });
    }
  );

  it('bounds the stderr drain after exit when close never arrives', async () => {
    await withPlatform('win32', async () => {
      testRunner.useFakeTimers();
      try {
        const child = proxyChild(4242, false);
        spawnMock.mockReturnValue(child);
        const start = startHandler();
        const result = start({}, proxyRequest('cluster-a'));
        await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
        child.emit('exit', 1, null);
        child.stderr.emit('data', 'final diagnostic');
        let settled = false;
        void result.then(() => (settled = true));
        await testRunner.advanceTimersByTimeAsync(999);
        expect(settled).toBe(false);
        await testRunner.advanceTimersByTimeAsync(1);

        await expect(result).resolves.toEqual({
          success: false,
          error: 'Cluster proxy exited before reporting readiness (code 1).\nfinal diagnostic',
        });
      } finally {
        testRunner.useRealTimers();
      }
    });
  });

  it('returns a failure when a spawned proxy errors before reporting ready', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild();
      const taskkillChild = proxyChild(3333);
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(taskkillChild);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stderr.emit('data', `${'x'.repeat(3000)}Azure CLI login required`);
      child.emit('error', new Error('proxy bootstrap failed'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      child.emit('exit', 1, null);
      taskkillChild.emit('exit', 0, null);

      const failure = await result;
      expect(failure.success).toBe(false);
      expect(failure.error).toContain(
        'Cluster proxy failed before readiness: proxy bootstrap failed'
      );
      expect(failure.error).toContain('Azure CLI login required');
      expect(failure.error!.length).toBeLessThan(2300);
    });
  });

  it('taskkills a live Windows child when launcher lookup fails before readiness', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild();
      const taskkill = new EventEmitter();
      execFileMock.mockImplementation((_command, _args, _options, callback) =>
        callback(new Error('CIM unavailable'), '', '')
      );
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(taskkill);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
      await testRunner.waitFor(() => expect(execFileMock).toHaveBeenCalledOnce());
      child.emit('error', new Error('proxy bootstrap failed'));

      await testRunner.waitFor(() =>
        expect(spawnMock).toHaveBeenLastCalledWith(
          'C:\\Windows\\System32\\taskkill.exe',
          ['/pid', '4242', '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        )
      );
      child.emit('exit', null, 'SIGKILL');
      taskkill.emit('exit', 0, null);

      await expect(result).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining('proxy bootstrap failed'),
      });
    });
  });

  it('taskkills a live Windows child during shutdown before launcher identity exists', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild();
      Object.defineProperty(child, 'pid', { value: undefined, configurable: true });
      const taskkill = new EventEmitter();
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(taskkill);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
      Object.defineProperty(child, 'pid', { value: 4242, configurable: true });
      child.emit('spawn');
      await testRunner.waitFor(() => expect(child.listenerCount('error')).toBeGreaterThan(0));

      const cleanup = killAllProxies();
      await testRunner.waitFor(() =>
        expect(spawnMock).toHaveBeenLastCalledWith(
          'C:\\Windows\\System32\\taskkill.exe',
          ['/pid', '4242', '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        )
      );
      expect(execFileMock).not.toHaveBeenCalled();
      child.emit('exit', null, 'SIGKILL');
      taskkill.emit('exit', 0, null);

      await expect(cleanup).resolves.toBeUndefined();
      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy exited before reporting readiness (signal SIGKILL).',
      });
    });
  });

  it('waits for a reachable endpoint after the banner before reporting initial readiness', async () => {
    await withPlatform('linux', async () => {
      testRunner.useFakeTimers();
      try {
        const child = proxyChild();
        spawnMock.mockReturnValue(child);
        const sockets: EventEmitter[] = [];
        createConnectionMock.mockImplementation(() => {
          const socket = new EventEmitter();
          (socket as any).destroy = testRunner.fn();
          sockets.push(socket);
          return socket;
        });
        const start = startHandler();
        const result = start({}, proxyRequest('cluster-a'));
        await testRunner.advanceTimersByTimeAsync(0);
        expect(spawnMock).toHaveBeenCalledOnce();
        let settled = false;
        void result.then(() => (settled = true));

        child.stdout.emit('data', 'Start sending kubectl requests');
        child.stdout.emit('data', 'Start sending kubectl requests');
        expect(createConnectionMock).toHaveBeenCalledExactlyOnceWith({
          host: '127.0.0.1',
          port: 47011,
        });
        await testRunner.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);
        sockets[0].emit('error', new Error('connection refused'));
        await testRunner.advanceTimersByTimeAsync(99);
        expect(createConnectionMock).toHaveBeenCalledOnce();
        await testRunner.advanceTimersByTimeAsync(1);
        expect(createConnectionMock).toHaveBeenCalledTimes(2);
        expect(settled).toBe(false);

        sockets[1].emit('connect');
        await expect(result).resolves.toEqual({ success: true });
        expect(sockets[0].listenerCount('error')).toBe(0);
        expect(sockets[1].listenerCount('connect')).toBe(0);
      } finally {
        testRunner.useRealTimers();
      }
    });
  });

  it('keeps the original startup deadline when the banner precedes a late listener', async () => {
    await withPlatform('linux', async () => {
      testRunner.useFakeTimers();
      try {
        const child = proxyChild();
        spawnMock.mockReturnValue(child);
        const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
        createConnectionMock.mockImplementation(() => {
          const socket = new EventEmitter();
          (socket as any).destroy = testRunner.fn();
          queueMicrotask(() => socket.emit('error', new Error('connection refused')));
          return socket;
        });
        const start = startHandler();
        const result = start({}, proxyRequest('cluster-a'));
        await testRunner.advanceTimersByTimeAsync(0);
        expect(spawnMock).toHaveBeenCalledOnce();
        await testRunner.advanceTimersByTimeAsync(29_000);
        child.stdout.emit('data', 'Start sending kubectl requests');
        await testRunner.advanceTimersByTimeAsync(999);
        expect(createConnectionMock).toHaveBeenCalled();
        expect(kill).not.toHaveBeenCalled();
        await testRunner.advanceTimersByTimeAsync(1);
        expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
        child.emit('exit', null, 'SIGKILL');

        await expect(result).resolves.toEqual({
          success: false,
          error: 'Cluster proxy did not report readiness within 30000ms.',
        });
      } finally {
        testRunner.useRealTimers();
      }
    });
  });

  it('reuses a live proxy after it has reported ready', async () => {
    const child = proxyChild();
    spawnMock.mockReturnValue(child);
    const start = startHandler();

    const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
    await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
    await expect(first).resolves.toEqual({ success: true });

    await expect(
      start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'))
    ).resolves.toEqual({ success: true });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('restarts a ready proxy whose local endpoint is no longer reachable', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      const secondChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();

      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(first).resolves.toEqual({ success: true });

      createConnectionMock.mockImplementationOnce(() => {
        const socket = new EventEmitter();
        (socket as any).destroy = testRunner.fn();
        queueMicrotask(() => socket.emit('error', new Error('connection refused')));
        return socket;
      });
      const restarted = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-1111, 'SIGKILL'));
      firstChild.emit('exit', null, 'SIGKILL');
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");

      await expect(restarted).resolves.toEqual({ success: true });
      expect(createConnectionMock).toHaveBeenCalledWith({
        host: '127.0.0.1',
        port: 47011,
      });
    });
  });

  it('does not trust a reachable port after its detached process group exits', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      const secondChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      const start = startHandler();
      const first = start({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stdout.emit('data', 'Start sending kubectl requests');
      await expect(first).resolves.toEqual({ success: true });
      expect(createConnectionMock).toHaveBeenCalledOnce();
      createConnectionMock.mockClear();
      firstChild.emit('exit', 0, null);
      testRunner.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('group is gone'), { code: 'ESRCH' });
      });

      const restarted = start({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      expect(createConnectionMock).not.toHaveBeenCalled();
      secondChild.stdout.emit('data', 'Start sending kubectl requests');
      await expect(restarted).resolves.toEqual({ success: true });
      expect(createConnectionMock).toHaveBeenCalledOnce();
    });
  });

  it('does not reuse a Windows endpoint after its owned listener exits', async () => {
    await withPlatform('win32', async () => {
      const firstChild = proxyChild(1111);
      const secondChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      const start = startHandler();
      const first = start({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stdout.emit('data', 'Start sending kubectl requests');
      await expect(first).resolves.toEqual({ success: true });
      expect(createConnectionMock).toHaveBeenCalledOnce();
      createConnectionMock.mockClear();
      firstChild.emit('exit', 0, null);
      execFileMock
        .mockImplementationOnce((_command, _args, _options, callback) => callback(null, '', ''))
        .mockImplementationOnce((_command, _args, _options, callback) => callback(null, '', ''));

      const restarted = start({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      expect(createConnectionMock).not.toHaveBeenCalled();
      secondChild.stdout.emit('data', 'Start sending kubectl requests');
      await expect(restarted).resolves.toEqual({ success: true });
      expect(createConnectionMock).toHaveBeenCalledOnce();
    });
  });

  it('rechecks authorization after resolving the Windows executable', async () => {
    await withPlatform('win32', async () => {
      const { handlers, ipcMain } = ipcMainMock();
      let capability = PROXY_CAPABILITY;
      let resolveStat!: (value: { isFile: () => boolean }) => void;
      statMock.mockImplementationOnce(() => new Promise(resolve => (resolveStat = resolve)));
      setupProxyHandlers(
        { id: 1 } as Electron.BrowserWindow,
        ipcMain,
        () => capability,
        async () => ({ PATH: 'C:\\trusted' })
      );
      const result = handlers.get('start-cluster-proxy')!({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(statMock).toHaveBeenCalledOnce());
      capability = 'replacement-capability';
      resolveStat({ isFile: () => true });
      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy capability is invalid.',
      });
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it('does not cache a ready proxy after caller authorization is revoked', async () => {
    await withPlatform('linux', async () => {
      const child = proxyChild();
      const replacement = proxyChild(5252);
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(replacement);
      const { handlers, ipcMain } = ipcMainMock();
      let authorized = true;
      setupProxyHandlers(
        { id: 1 } as Electron.BrowserWindow,
        ipcMain,
        PROXY_CAPABILITY,
        async () => ({ PATH: '/test/bin' }),
        () => authorized
      );

      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = handlers.get('start-cluster-proxy')!;
      const first = start({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      authorized = false;
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL'));
      child.emit('exit', null, 'SIGKILL');
      await expect(first).resolves.toEqual({
        success: false,
        error: 'Cluster proxy caller is invalid.',
      });

      authorized = true;
      const retried = start({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      replacement.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(retried).resolves.toEqual({ success: true });
    });
  });

  it('does not signal a reused group after its owned supervisor exits', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(4242);
      const secondChild = proxyChild(5252);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(result).resolves.toEqual({ success: true });

      Object.defineProperty(firstChild, 'exitCode', { value: 0, configurable: true });
      firstChild.emit('exit', 0, null);
      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);

      const restarted = start({}, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(restarted).resolves.toEqual({ success: true });
      expect(kill).not.toHaveBeenCalledWith(-4242, expect.anything());
      const shutdown = killAllProxies();
      await testRunner.waitFor(() => expect(kill).toHaveBeenCalledWith(-5252, 'SIGKILL'));
      secondChild.emit('exit', null, 'SIGKILL');
      await expect(shutdown).resolves.toBeUndefined();
    });
  });

  it('returns a failure when proxy readiness times out', async () => {
    await withPlatform('linux', async () => {
      testRunner.useFakeTimers();
      const child = proxyChild();
      spawnMock.mockReturnValue(child);
      testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.advanceTimersByTimeAsync(30_000);
      child.emit('exit', null, 'SIGKILL');

      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy did not report readiness within 30000ms.',
      });
      testRunner.useRealTimers();
    });
  });

  it('keeps the failed port reserved until timeout termination completes', async () => {
    await withPlatform('linux', async () => {
      testRunner.useFakeTimers();
      const firstChild = proxyChild(1111);
      const secondChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();

      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      const second = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-b'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stderr.emit('data', 'Azure CLI authentication timed out');
      await testRunner.advanceTimersByTimeAsync(30_000);
      expect(spawnMock).toHaveBeenCalledTimes(1);

      let firstSettled = false;
      void first.then(() => (firstSettled = true));
      await Promise.resolve();
      expect(firstSettled).toBe(false);

      firstChild.emit('exit', null, 'SIGKILL');
      await expect(first).resolves.toEqual({
        success: false,
        error:
          'Cluster proxy did not report readiness within 30000ms.\nAzure CLI authentication timed out',
      });
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      expect(spawnMock.mock.calls[1][1].join(' ')).toContain('47011');
      secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-b' context\n");
      await expect(second).resolves.toEqual({ success: true });
      testRunner.useRealTimers();
    });
  });

  it('waits for Windows taskkill before releasing a timed-out port', async () => {
    await withPlatform('win32', async () => {
      testRunner.useFakeTimers();
      const firstChild = proxyChild(1111);
      const taskkillChild = proxyChild(3333);
      const secondChild = proxyChild(2222);
      spawnMock
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(taskkillChild)
        .mockReturnValueOnce(secondChild);
      const start = startHandler();

      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      const second = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-b'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      await testRunner.advanceTimersByTimeAsync(30_000);
      expect(spawnMock.mock.calls[1].slice(0, 2)).toEqual([
        'C:\\Windows\\System32\\taskkill.exe',
        ['/pid', '1111', '/T', '/F'],
      ]);

      let firstSettled = false;
      void first.then(() => (firstSettled = true));
      firstChild.emit('exit', null, 'SIGKILL');
      await testRunner.advanceTimersByTimeAsync(0);
      expect(firstSettled).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(2);

      taskkillChild.emit('exit', 0, null);
      await expect(first).resolves.toEqual({
        success: false,
        error: 'Cluster proxy did not report readiness within 30000ms.',
      });
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(3));
      expect(spawnMock.mock.calls[2][1].join(' ')).toContain('47011');
      secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-b' context\n");
      await expect(second).resolves.toEqual({ success: true });
      testRunner.useRealTimers();
    });
  });

  it.each([50, 4_800])(
    'replaces a Windows proxy when its identity lookup takes %ims and it exits before taskkill completes',
    async lookupDelay => {
      await withPlatform('win32', async () => {
        testRunner.useFakeTimers();
        try {
          const firstChild = proxyChild(1111);
          const taskkill = new EventEmitter();
          const replacementChild = proxyChild(2222);
          spawnMock
            .mockReturnValueOnce(firstChild)
            .mockReturnValueOnce(taskkill)
            .mockReturnValueOnce(replacementChild);
          const start = startHandler();
          const first = start({}, proxyRequest('cluster-a'));
          await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
          firstChild.stdout.emit('data', 'Start sending kubectl requests');
          await expect(first).resolves.toEqual({ success: true });
          execFileMock.mockImplementationOnce((_command, _args, _options, callback) => {
            setTimeout(
              () =>
                callback(
                  null,
                  JSON.stringify({
                    pid: 1111,
                    creationDate: '2026-08-01T00:00:00.000000+00:00',
                    executablePath: 'C:\\Windows\\System32\\cmd.exe',
                  }),
                  ''
                ),
              lookupDelay
            );
          });

          const replacement = start(
            {},
            {
              ...proxyRequest('cluster-a'),
              resourceGroup: 'replacement-rg',
            }
          );
          await testRunner.advanceTimersByTimeAsync(lookupDelay);
          expect(spawnMock.mock.calls[1].slice(0, 2)).toEqual([
            'C:\\Windows\\System32\\taskkill.exe',
            ['/pid', '1111', '/T', '/F'],
          ]);
          await testRunner.advanceTimersByTimeAsync(300);
          firstChild.emit('exit', null, 'SIGKILL');
          await testRunner.advanceTimersByTimeAsync(100);
          taskkill.emit('exit', 0, null);
          await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(3));
          replacementChild.stdout.emit('data', 'Start sending kubectl requests');

          await expect(replacement).resolves.toEqual({ success: true });
          expect(spawnMock.mock.calls[2][1].join(' ')).toContain('replacement-rg');
        } finally {
          testRunner.useRealTimers();
        }
      });
    }
  );

  it('bounds the Windows child-exit wait after successful taskkill', async () => {
    await withPlatform('win32', async () => {
      testRunner.useFakeTimers();
      try {
        const firstChild = proxyChild(1111);
        const taskkill = new EventEmitter();
        const replacementChild = proxyChild(2222);
        spawnMock
          .mockReturnValueOnce(firstChild)
          .mockReturnValueOnce(taskkill)
          .mockReturnValueOnce(replacementChild);
        const start = startHandler();
        const first = start({}, proxyRequest('cluster-a'));
        await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
        firstChild.stdout.emit('data', 'Start sending kubectl requests');
        await expect(first).resolves.toEqual({ success: true });

        const replacement = start(
          {},
          {
            ...proxyRequest('cluster-a'),
            resourceGroup: 'replacement-rg',
          }
        );
        await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
        taskkill.emit('exit', 0, null);
        await testRunner.advanceTimersByTimeAsync(4_999);
        expect(spawnMock).toHaveBeenCalledTimes(2);
        await testRunner.advanceTimersByTimeAsync(1);
        await expect(replacement).resolves.toEqual({
          success: false,
          error: 'The previous cluster proxy could not be terminated.',
        });
        expect(spawnMock).toHaveBeenCalledTimes(2);
      } finally {
        testRunner.useRealTimers();
      }
    });
  });

  it('does not spawn a queued proxy after shutdown begins', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      spawnMock.mockReturnValue(firstChild);
      testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();

      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      const second = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-b'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

      const cleanup = killAllProxies();
      firstChild.emit('exit', null, 'SIGKILL');
      await cleanup;

      await expect(first).resolves.toEqual({
        success: false,
        error: 'Cluster proxy exited before reporting readiness (signal SIGKILL).',
      });
      await expect(second).resolves.toEqual({
        success: false,
        error: 'The app is shutting down.',
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  it('awaits Windows tree termination when shutdown begins during spawn', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(1111);
      const taskkillChild = proxyChild(3333);
      let cleanup!: Promise<void>;
      spawnMock
        .mockImplementationOnce(() => {
          cleanup = killAllProxies();
          return child;
        })
        .mockReturnValueOnce(taskkillChild);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      await expect(cleanup).resolves.toBeUndefined();

      let resultSettled = false;
      void result.then(() => (resultSettled = true));
      await Promise.resolve();
      expect(resultSettled).toBe(false);

      child.emit('exit', null, 'SIGKILL');
      taskkillChild.emit('exit', 0, null);
      await expect(result).resolves.toEqual({
        success: false,
        error: 'The app is shutting down.',
      });
    });
  });

  it('fails replacement safely when the previous proxy cannot be signaled', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      const secondChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      const killError = Object.assign(new Error('not permitted'), { code: 'EPERM' });
      testRunner.spyOn(process, 'kill').mockImplementation(() => {
        throw killError;
      });
      const start = startHandler();
      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(first).resolves.toEqual({ success: true });

      await expect(
        start({} as Electron.IpcMainInvokeEvent, {
          ...proxyRequest('cluster-a'),
          resourceGroup: 'replacement-rg',
        })
      ).resolves.toEqual({
        success: false,
        error: 'The previous cluster proxy could not be terminated.',
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);

      firstChild.emit('exit', null, 'SIGKILL');
    });
  });

  it('bounds shutdown cleanup when a signaled child never exits', async () => {
    await withPlatform('linux', async () => {
      testRunner.useFakeTimers();
      try {
        const child = proxyChild();
        spawnMock.mockReturnValue(child);
        testRunner.spyOn(process, 'kill').mockReturnValue(true);
        const start = startHandler();
        const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
        await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

        const cleanup = killAllProxies();
        let cleanupSettled = false;
        void cleanup.then(() => (cleanupSettled = true));
        await testRunner.advanceTimersByTimeAsync(4_999);
        expect(cleanupSettled).toBe(false);
        await testRunner.advanceTimersByTimeAsync(1);
        await expect(cleanup).resolves.toBeUndefined();

        child.emit('exit', null, 'SIGKILL');
        await expect(result).resolves.toEqual({
          success: false,
          error: 'Cluster proxy exited before reporting readiness (signal SIGKILL).',
        });
      } finally {
        testRunner.useRealTimers();
      }
    });
  });

  it('kills the POSIX process group on shutdown', async () => {
    await withPlatform('linux', async () => {
      const child = proxyChild();
      spawnMock.mockReturnValue(child);
      const kill = testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

      const cleanup = killAllProxies();

      expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
      let cleanupSettled = false;
      void cleanup.then(() => (cleanupSettled = true));
      await Promise.resolve();
      expect(cleanupSettled).toBe(false);
      child.emit('exit', null, 'SIGKILL');
      await expect(cleanup).resolves.toBeUndefined();
      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy exited before reporting readiness (signal SIGKILL).',
      });
    });
  });

  it('kills the Windows child tree on shutdown', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild();
      spawnMock.mockReturnValue(child);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      spawnMock.mockClear();
      const taskkill = new EventEmitter();
      spawnMock.mockReturnValue(taskkill);

      const cleanup = killAllProxies();

      await testRunner.waitFor(() =>
        expect(spawnMock).toHaveBeenCalledWith(
          'C:\\Windows\\System32\\taskkill.exe',
          ['/pid', '4242', '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        )
      );
      child.emit('exit', null, 'SIGKILL');
      let cleanupSettled = false;
      void cleanup.then(() => (cleanupSettled = true));
      await Promise.resolve();
      expect(cleanupSettled).toBe(false);
      taskkill.emit('exit', 0, null);
      await expect(cleanup).resolves.toBeUndefined();
      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy exited before reporting readiness (signal SIGKILL).',
      });
    });
  });

  it('uses absolute Windows system helpers when plugin directories are on PATH', async () => {
    await withPlatform('win32', async () => {
      testRunner.stubEnv('SystemRoot', 'C:\\Windows');
      testRunner.stubEnv('PATH', 'C:\\plugins\\headlamp_minikube\\bin');
      const child = proxyChild();
      spawnMock.mockReturnValue(child);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(result).resolves.toEqual({ success: true });

      expect(spawnMock.mock.calls[0][0]).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(execFileMock).toHaveBeenCalled();
      for (const [command] of execFileMock.mock.calls) {
        expect(command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      }

      const taskkill = new EventEmitter();
      spawnMock.mockClear();
      spawnMock.mockReturnValue(taskkill);
      const cleanup = killAllProxies();
      await testRunner.waitFor(() =>
        expect(spawnMock).toHaveBeenCalledWith(
          'C:\\Windows\\System32\\taskkill.exe',
          ['/pid', '4242', '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        )
      );
      child.emit('exit', null, 'SIGKILL');
      taskkill.emit('exit', 0, null);
      await expect(cleanup).resolves.toBeUndefined();
    });
  });

  it('allows retrying after a Windows launcher exits before readiness', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      const replacement = proxyChild(5252);
      let launcherQueries = 0;
      execFileMock.mockImplementation((_command, args, _options, callback) => {
        const script = args.at(-1);
        if (script.includes('ProcessId = 4242')) {
          launcherQueries++;
          callback(
            null,
            launcherQueries === 1
              ? JSON.stringify({
                  pid: 4242,
                  creationDate: '2026-08-01T00:00:00.000000+00:00',
                  executablePath: 'C:\\Windows\\System32\\cmd.exe',
                })
              : '',
            ''
          );
          return;
        }
        callback(null, '', '');
      });
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(replacement);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.emit('exit', 1, null);

      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy exited before reporting readiness (code 1).',
      });
      const retry = start({} as Electron.IpcMainInvokeEvent, {
        ...proxyRequest('cluster-a'),
        resourceGroup: 'replacement-rg',
      });
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      replacement.emit('exit', 1, null);
      await expect(retry).resolves.toEqual({
        success: false,
        error: 'Cluster proxy exited before reporting readiness (code 1).',
      });
      await killAllProxies();
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });
  });

  it('falls back to the live Windows launcher PID when identity lookup fails', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      const taskkill = new EventEmitter() as ChildProcessWithoutNullStreams;
      execFileMock.mockImplementation((_command, _args, _options, callback) =>
        callback(new Error('WMI unavailable'), '', '')
      );
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(taskkill);
      const start = startHandler();

      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      expect(spawnMock).toHaveBeenLastCalledWith(
        'C:\\Windows\\System32\\taskkill.exe',
        ['/pid', '4242', '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' }
      );
      child.emit('exit', null, 'SIGKILL');
      taskkill.emit('exit', 0, null);
      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy listener process could not be identified.',
      });
    });
  });

  it('treats a gone Windows process as terminated after taskkill exit 128', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      const taskkill = new EventEmitter() as ChildProcessWithoutNullStreams;
      let identityQueries = 0;
      execFileMock.mockImplementation((_command, args, _options, callback) => {
        const script = String(args.at(-1));
        if (script.includes('ProcessId = 4242') && !script.includes('-LocalPort')) {
          identityQueries++;
          callback(
            null,
            identityQueries < 3
              ? JSON.stringify({
                  pid: 4242,
                  creationDate: '2026-08-01T00:00:00.000000+00:00',
                  executablePath: 'C:\\Windows\\System32\\cmd.exe',
                })
              : '',
            ''
          );
          return;
        }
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
      });
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(taskkill);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(result).resolves.toEqual({ success: true });

      const cleanup = killAllProxies();
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      taskkill.emit('exit', 128, null);
      child.emit('exit', null, 'SIGKILL');
      await expect(cleanup).resolves.toBeUndefined();
    });
  });

  it('kills the verified non-detached Windows listener after its launcher exits', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      spawnMock.mockReturnValue(child);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(result).resolves.toEqual({ success: true });
      expect(spawnMock.mock.calls[0][2]).toMatchObject({ detached: false });
      expect(execFileMock.mock.calls[1][1].at(-1)).toContain("-LocalAddress '127.0.0.1'");
      expect(execFileMock.mock.calls[1][1].at(-1)).toContain('ParentProcessId');
      expect(execFileMock.mock.calls[1][1].at(-1)).toContain('ProcessId = 4242');
      child.emit('exit', 0, null);
      spawnMock.mockClear();
      const taskkill = new EventEmitter();
      spawnMock.mockReturnValue(taskkill);

      const cleanup = killAllProxies();

      await testRunner.waitFor(() =>
        expect(spawnMock).toHaveBeenCalledWith(
          'C:\\Windows\\System32\\taskkill.exe',
          ['/pid', '9001', '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        )
      );
      expect(execFileMock).toHaveBeenCalledTimes(3);
      expect(execFileMock.mock.calls[0][1].at(-1)).toContain('ProcessId = 4242');
      expect(execFileMock.mock.calls[1][1].at(-1)).toContain('-LocalPort 47011');
      expect(execFileMock.mock.calls[2][1].at(-1)).toContain('ProcessId = 9001');
      taskkill.emit('exit', 0, null);
      await expect(cleanup).resolves.toBeUndefined();
    });
  });

  it('waits for listener ownership when the Windows launcher exits during discovery', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      let listenerCallback:
        | ((error: Error | null, stdout: string, stderr: string) => void)
        | undefined;
      execFileMock.mockImplementation((_command, args, _options, callback) => {
        const script = args.at(-1);
        if (script.includes('-LocalPort')) {
          listenerCallback = callback;
          return;
        }
        if (script.includes('ProcessId = 4242')) {
          callback(
            null,
            child.exitCode === null
              ? JSON.stringify({
                  pid: 4242,
                  creationDate: '2026-08-01T00:00:00.000000+00:00',
                  executablePath: 'C:\\Windows\\System32\\cmd.exe',
                })
              : '',
            ''
          );
          return;
        }
        callback(
          null,
          JSON.stringify({
            pid: 9001,
            creationDate: '2026-08-01T00:00:00.000000+00:00',
            executablePath: 'C:\\Program Files\\AzureConnectedMachineAgent\\ArcProxy.exe',
          }),
          ''
        );
      });
      spawnMock.mockReturnValue(child);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await testRunner.waitFor(() => expect(listenerCallback).toBeDefined());
      child.emit('exit', 0, null);
      spawnMock.mockClear();
      const taskkill = new EventEmitter();
      spawnMock.mockReturnValue(taskkill);

      const cleanup = killAllProxies();
      await Promise.resolve();
      expect(spawnMock).not.toHaveBeenCalled();
      listenerCallback!(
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
      await testRunner.waitFor(() =>
        expect(spawnMock).toHaveBeenCalledWith(
          'C:\\Windows\\System32\\taskkill.exe',
          ['/pid', '9001', '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }
        )
      );
      taskkill.emit('exit', 0, null);

      await expect(cleanup).resolves.toBeUndefined();
      await expect(result).resolves.toEqual({ success: true });
    });
  });

  it('rejects a Windows listener that reports a different launcher identity', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      const taskkill = new EventEmitter();
      execFileMock.mockImplementation((_command, args, _options, callback) => {
        const script = args.at(-1);
        callback(
          null,
          JSON.stringify(
            script.includes('-LocalPort')
              ? {
                  pid: 9001,
                  creationDate: '2026-08-01T00:00:00.000000+00:00',
                  executablePath: 'C:\\Program Files\\AzureConnectedMachineAgent\\ArcProxy.exe',
                  launcherCreationDate: '2026-08-02T00:00:00.000000+00:00',
                  launcherExecutablePath: 'C:\\Windows\\System32\\unrelated.exe',
                }
              : {
                  pid: 4242,
                  creationDate: '2026-08-01T00:00:00.000000+00:00',
                  executablePath: 'C:\\Windows\\System32\\cmd.exe',
                }
          ),
          ''
        );
      });
      spawnMock.mockReturnValueOnce(child).mockReturnValueOnce(taskkill);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      child.emit('exit', null, 'SIGKILL');
      taskkill.emit('exit', 0, null);

      await expect(result).resolves.toEqual({
        success: false,
        error: 'Cluster proxy listener process could not be identified.',
      });
    });
  });

  it('does not kill a reused Windows listener PID', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      spawnMock.mockReturnValue(child);
      const start = startHandler();
      const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(result).resolves.toEqual({ success: true });
      child.emit('exit', 0, null);

      execFileMock.mockImplementationOnce((_command, _args, _options, callback) =>
        callback(
          null,
          JSON.stringify({
            pid: 9001,
            creationDate: '2026-08-02T00:00:00.000000+00:00',
            executablePath: 'C:\\Windows\\System32\\unrelated.exe',
          }),
          ''
        )
      );
      spawnMock.mockClear();

      await expect(killAllProxies()).resolves.toBeUndefined();
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it('retains an exited Windows proxy when its listener identity lookup fails', async () => {
    await withPlatform('win32', async () => {
      const child = proxyChild(4242);
      spawnMock.mockReturnValue(child);
      const start = startHandler();
      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(first).resolves.toEqual({ success: true });
      child.emit('exit', 0, null);
      execFileMock.mockImplementationOnce((_command, _args, _options, callback) =>
        callback(new Error('PowerShell unavailable'), '', '')
      );
      spawnMock.mockClear();
      spawnMock.mockImplementation(() => {
        throw new Error('replacement should not spawn');
      });

      await expect(
        start({} as Electron.IpcMainInvokeEvent, {
          ...proxyRequest('cluster-a'),
          resourceGroup: 'replacement-rg',
        })
      ).resolves.toEqual({
        success: false,
        error: 'The previous cluster proxy could not be terminated.',
      });
      expect(spawnMock).not.toHaveBeenCalled();
    });
  });

  it('replaces a detached proxy after its launcher exits from a signal', async () => {
    await withPlatform('linux', async () => {
      const firstChild = proxyChild(1111);
      const secondChild = proxyChild(2222);
      spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
      testRunner.spyOn(process, 'kill').mockReturnValue(true);
      const start = startHandler();
      const first = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      firstChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");
      await expect(first).resolves.toEqual({ success: true });
      firstChild.emit('exit', null, 'SIGTERM');

      const replacement = start({} as Electron.IpcMainInvokeEvent, {
        ...proxyRequest('cluster-a'),
        resourceGroup: 'replacement-rg',
      });
      await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      secondChild.stdout.emit('data', "Start sending kubectl requests on 'cluster-a' context\n");

      await expect(replacement).resolves.toEqual({ success: true });
    });
  });

  it('bounds shutdown when Windows taskkill never settles', async () => {
    await withPlatform('win32', async () => {
      testRunner.useFakeTimers();
      try {
        const child = proxyChild();
        spawnMock.mockReturnValue(child);
        const start = startHandler();
        const result = start({} as Electron.IpcMainInvokeEvent, proxyRequest('cluster-a'));
        await testRunner.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
        const taskkill = new EventEmitter();
        spawnMock.mockReturnValue(taskkill);

        const cleanup = killAllProxies();
        let cleanupSettled = false;
        void cleanup.then(() => (cleanupSettled = true));
        await testRunner.advanceTimersByTimeAsync(4_999);
        expect(cleanupSettled).toBe(false);
        await testRunner.advanceTimersByTimeAsync(1);
        await expect(cleanup).resolves.toBeUndefined();

        child.emit('exit', null, 'SIGKILL');
        await expect(result).resolves.toEqual({
          success: false,
          error: 'Cluster proxy exited before reporting readiness (signal SIGKILL).',
        });
      } finally {
        testRunner.useRealTimers();
      }
    });
  });
});
