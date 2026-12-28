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

import { defaultUserPluginsDir } from '@headlamp-k8s/pluginctl/plugin-management';
import { ChildProcessWithoutNullStreams, execFile, spawn, SpawnOptions } from 'child_process';
import type { BrowserWindow } from 'electron';
import { stat } from 'fs/promises';
import { createConnection, createServer } from 'net';
import path from 'path';
import { sanitizeExecutableEnvironment } from './shellEnv';

/** Minimum identity shared by every managed cluster proxy target. */
export interface ManagedProxyTarget {
  /** Kubeconfig context that the proxy makes reachable. */
  cluster: string;
}

/** A cluster target accepted by `az connectedk8s proxy`. */
export interface ClusterProxyTarget extends ManagedProxyTarget {
  /** Azure connected Kubernetes resource name passed to `az connectedk8s proxy --name`. */
  cluster: string;
  /** Azure subscription UUID containing the cluster. */
  subscriptionId: string;
  /** Azure resource group containing the cluster. */
  resourceGroup: string;
}

/** A proxy request carrying the renderer capability. */
export interface StartProxyRequest extends ClusterProxyTarget {
  /** Unpredictable capability injected only into the authorized plugin. */
  capabilitySecret: string;
}

/** Result returned to the authorized renderer plugin. */
export interface StartProxyResult {
  /** Whether the proxy is ready for requests or was already running and reachable. */
  success: boolean;
  /** Provider endpoint made available after readiness, when needed by the caller. */
  endpoint?: {
    /** Loopback host owned by the shared proxy lifecycle. */
    host: '127.0.0.1';
    /** Allocated local port forwarded to the provider endpoint. */
    port: number;
  };
  /** Stable failure detail when startup was rejected or failed. */
  error?: string;
}

/** Executable, arguments, and fixed options used to launch a proxy. */
export interface ProxySpawnSpec {
  /** Executable passed to Node's process launcher. */
  command: string;
  /** Arguments passed without shell interpolation. */
  args: string[];
  /** Process options required for lifecycle management. */
  options: SpawnOptions;
}

/** Result of validating a provider-specific proxy request. */
export interface ManagedProxyValidation<TTarget extends ManagedProxyTarget> {
  /** Validated target accepted by the provider. */
  target?: TTarget;
  /** Stable error returned when validation rejects the request. */
  error?: string;
}

/** Lifecycle state supplied to a provider-specific readiness strategy. */
export interface ProxyReadinessContext {
  /** Spawned provider process whose readiness must be established. */
  child: ChildProcessWithoutNullStreams;
  /** Loopback port reserved by the shared lifecycle manager. */
  localPort: number;
  /** Maximum time allowed for provider startup. */
  timeoutMs: number;
  /** Adds shared bounded diagnostics to a provider-specific failure. */
  formatError: (message: string) => string;
}

/** Provider-specific behavior hosted by the shared proxy lifecycle. */
export interface ManagedProxyProvider<TTarget extends ManagedProxyTarget> {
  /** Stable provider ID used to isolate target identity across providers. */
  id: string;
  /** Validates and converts an untrusted IPC request into a provider target. */
  validateRequest: (request: unknown) => ManagedProxyValidation<TTarget>;
  /** Returns the provider-specific part of a target's stable identity. */
  targetKey: (target: TTarget) => string;
  /** Builds a process invocation using only the sanitized executable search path. */
  buildSpawnSpec: (
    target: TTarget,
    localPort: number,
    environment: NodeJS.ProcessEnv
  ) => ProxySpawnSpec | Promise<ProxySpawnSpec>;
  /** Waits until the provider has made its local endpoint usable. */
  waitUntilReady: (context: ProxyReadinessContext) => Promise<StartProxyResult>;
}

interface ProxyChildEntry {
  child: ChildProcessWithoutNullStreams;
  group: boolean;
  providerId: string;
  targetKey: string;
  target: ManagedProxyTarget;
  port: number;
  readyResult?: StartProxyResult;
  stderrTail: string;
  windowsLauncherProcessIdentity?: WindowsProcessIdentity;
  windowsLauncherIdentityLookup?: Promise<void>;
  windowsListenerProcessIdentity?: WindowsProcessIdentity;
  windowsListenerIdentityLookup?: Promise<WindowsProcessIdentityLookup>;
  termination?: Promise<boolean>;
  releaseOnTerminationFailure?: boolean;
}

function windowsSystem32Path(...segments: string[]): string {
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.win32.join(windowsRoot, 'System32', ...segments);
}

interface WindowsProcessIdentity {
  pid: number;
  creationDate: string;
  executablePath: string;
}

type WindowsProcessIdentityLookup =
  | { status: 'found'; identity: WindowsProcessIdentity }
  | { status: 'absent' }
  | { status: 'failed' };

interface ProxyStart {
  result: StartProxyResult;
  entry?: ProxyChildEntry;
}

const proxyChildren = new Set<ProxyChildEntry>();
// Only the latest target for each kubeconfig context can coalesce duplicate requests.
const startingProxies = new Map<string, { startKey: string; promise: Promise<StartProxyResult> }>();
let proxyStartQueue: Promise<unknown> = Promise.resolve();
let isShuttingDown = false;

const READY_MATCH_TAIL_CHARS = 256;
const STDERR_TAIL_CHARS = 2_048;
const PROXY_READY_TIMEOUT_MS = 30_000;
const PROXY_LIVENESS_TIMEOUT_MS = 1_000;
const PROXY_READINESS_RETRY_MS = 100;
const PROXY_STDIO_CLOSE_TIMEOUT_MS = 1_000;
const PROXY_TERMINATION_TIMEOUT_MS = 5_000;
const POSIX_AZURE_SUPERVISOR_SCRIPT = String.raw`
const { execFile, spawn } = require('node:child_process');
const [command, ...args] = process.argv.slice(1);
const MAX_PROBE_FAILURES = 3;
let childExited = false;
let childExitCode = 1;
let childError;
let checking = false;
let probeFailures = 0;
const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.once('exit', (code, signal) => {
  childExitCode = code === null ? (signal ? 1 : 0) : code;
  childExited = true;
});
child.once('error', error => {
  childError = error;
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  childExited = true;
});
function finish() {
  clearInterval(interval);
  process.exit(childError ? 1 : childExitCode);
}
function probeFailed(error) {
  checking = false;
  probeFailures++;
  if (error && (error.code === 'ENOENT' || error.code === 'EACCES') ||
      probeFailures >= MAX_PROBE_FAILURES) finish();
}
const interval = setInterval(() => {
  if (!childExited || checking) return;
  checking = true;
  let probe;
  try {
    probe = execFile('ps', ['-A', '-o', 'pgid=', '-o', 'pid='], { timeout: 1_000 }, (error, output) => {
      if (error) {
        probeFailed(error);
        return;
      }
      if (typeof output !== 'string') {
        probeFailed();
        return;
      }
      const lines = output.trim() ? output.trim().split(/\n/) : [];
      const processes = lines.map(line => line.trim().split(/\s+/).map(Number));
      if (processes.some(parts => parts.length !== 2 || !Number.isInteger(parts[0]) || parts[0] < 0 || !Number.isInteger(parts[1]) || parts[1] <= 0)) {
        probeFailed();
        return;
      }
      checking = false;
      probeFailures = 0;
      const members = processes.filter(parts => parts[0] === process.pid &&
        parts[1] !== process.pid && parts[1] !== probe?.pid);
      if (members.length === 0) finish();
    });
  } catch (error) {
    probeFailed(error);
  }
}, 100);
`;
const WINDOWS_PROCESS_QUERY_TIMEOUT_MS = 5_000;
const FIRST_PROXY_PORT = 47_011;
const PROXY_PORT_STEP = 2;
const SUBSCRIPTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_GROUP_PATTERN = /^[A-Za-z0-9_().-]{1,90}$/;
const CLUSTER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

/**
 * Removes user-plugin executable directories from a proxy child environment.
 *
 * @param environment - Shell environment resolved for the proxy process.
 * @param userPluginsDir - Root containing user-installed plugins.
 * @returns A copied environment whose PATH variants exclude the user-plugin root.
 */
export function sanitizeProxyEnvironment(
  environment: NodeJS.ProcessEnv,
  userPluginsDir: string = defaultUserPluginsDir()
): NodeJS.ProcessEnv {
  return sanitizeExecutableEnvironment(environment, [userPluginsDir]);
}

/** Quotes a validated dynamic value for an explicit `cmd.exe` command string. */
function quoteWindowsCommandArg(value: string): string {
  if (/["%\r\n]/.test(value)) {
    throw new Error('The cluster proxy command contains unsafe Windows characters.');
  }
  return `"${value}"`;
}

/** Resolves Azure CLI without allowing cmd.exe to search the current directory. */
async function resolveWindowsAzureCli(environment: NodeJS.ProcessEnv): Promise<string> {
  for (const directory of environment.PATH?.split(';') ?? []) {
    if (!path.win32.isAbsolute(directory)) {
      continue;
    }
    const executable = path.win32.join(directory, 'az.cmd');
    try {
      if ((await stat(executable)).isFile()) {
        return executable;
      }
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      ) {
        throw error;
      }
    }
  }
  throw new Error('Azure CLI az.cmd was not found on the sanitized executable search path.');
}

/**
 * Builds the platform-specific proxy process invocation.
 *
 * Windows installs Azure CLI as `az.cmd`, which Node cannot execute directly.
 * The validated target values contain no shell metacharacters, so an explicit
 * `cmd.exe` invocation can execute that entry point without accepting arbitrary
 * shell input.
 *
 * @param target - Validated Azure cluster target.
 * @param port - Local API server port reserved for this proxy target.
 * @param platform - Host platform, overridable for tests.
 * @param commandShell - Windows command interpreter path.
 * @param environment - Sanitized environment used to resolve the Windows entry point.
 * @returns Process launch specification.
 */
export async function buildProxySpawnSpec(
  target: ClusterProxyTarget,
  port: number,
  platform: NodeJS.Platform = process.platform,
  commandShell: string = windowsSystem32Path('cmd.exe'),
  environment: NodeJS.ProcessEnv = process.env
): Promise<ProxySpawnSpec> {
  const proxyArgs = [
    'connectedk8s',
    'proxy',
    '--subscription',
    target.subscriptionId,
    '--resource-group',
    target.resourceGroup,
    '--name',
    target.cluster,
    '--port',
    String(port),
  ];
  const options = { detached: true, shell: false, windowsHide: true };

  if (platform === 'win32') {
    const executable = await resolveWindowsAzureCli(environment);
    const windowsProxyArgs = [
      'connectedk8s',
      'proxy',
      '--subscription',
      quoteWindowsCommandArg(target.subscriptionId),
      '--resource-group',
      quoteWindowsCommandArg(target.resourceGroup),
      '--name',
      quoteWindowsCommandArg(target.cluster),
      '--port',
      quoteWindowsCommandArg(String(port)),
    ];
    return {
      command: commandShell,
      args: [
        '/d',
        '/s',
        '/v:off',
        '/c',
        `"${[quoteWindowsCommandArg(executable), ...windowsProxyArgs].join(' ')}"`,
      ],
      options: { ...options, detached: false, windowsVerbatimArguments: true },
    };
  }

  return { command: 'az', args: proxyArgs, options };
}

/** Returns a stable identity for a complete provider and target pair. */
function proxyTargetKey<TTarget extends ManagedProxyTarget>(
  provider: ManagedProxyProvider<TTarget>,
  target: TTarget
): string {
  return JSON.stringify([provider.id, provider.targetKey(target)]);
}

/** Returns a live child associated with the complete provider target. */
function liveChildForTarget<TTarget extends ManagedProxyTarget>(
  provider: ManagedProxyProvider<TTarget>,
  target: TTarget
): ProxyChildEntry | undefined {
  const key = proxyTargetKey(provider, target);
  for (const entry of proxyChildren) {
    if (entry.providerId === provider.id && entry.targetKey === key) {
      return entry;
    }
  }
  return undefined;
}

/** Returns live children using the kubeconfig context that a replacement will rewrite. */
function liveChildrenForCluster(cluster: string): ProxyChildEntry[] {
  return [...proxyChildren].filter(entry => entry.target.cluster === cluster);
}

/** Returns whether a loopback port can be reserved by this process. */
function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    const onError = () => resolve(false);
    server.once('error', onError);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.off('error', onError);
      server.close(() => resolve(true));
    });
  });
}

/** Allocates an API/client port pair not used by this module or another process. */
async function nextProxyPort(): Promise<number | undefined> {
  const usedPorts = new Set([...proxyChildren].map(entry => entry.port));
  let port = FIRST_PROXY_PORT;
  while (port <= 65_535) {
    if (
      !usedPorts.has(port) &&
      (await isPortAvailable(port - 1)) &&
      (await isPortAvailable(port))
    ) {
      return port;
    }
    port += PROXY_PORT_STEP;
  }
  return undefined;
}

/** Returns whether a managed proxy still accepts connections on its loopback endpoint. */
function isProxyEndpointReachable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
      socket.destroy();
      resolve(reachable);
    };
    const onConnect = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), PROXY_LIVENESS_TIMEOUT_MS);
    timer.unref?.();
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/** Runs a bounded PowerShell query that resolves one Windows process identity. */
function queryWindowsProcessIdentity(script: string): Promise<WindowsProcessIdentityLookup> {
  return new Promise(resolve => {
    execFile(
      windowsSystem32Path('WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        timeout: WINDOWS_PROCESS_QUERY_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve({ status: 'failed' });
          return;
        }
        if (!stdout.trim()) {
          resolve({ status: 'absent' });
          return;
        }
        try {
          const identity = JSON.parse(stdout.trim()) as Partial<WindowsProcessIdentity>;
          if (
            Number.isInteger(identity.pid) &&
            identity.pid! > 0 &&
            typeof identity.creationDate === 'string' &&
            identity.creationDate.length > 0 &&
            typeof identity.executablePath === 'string'
          ) {
            resolve({ status: 'found', identity: identity as WindowsProcessIdentity });
            return;
          }
        } catch {
          // Malformed utility output cannot prove that the process is absent.
        }
        resolve({ status: 'failed' });
      }
    );
  });
}

/** Resolves a loopback listener that descends from the captured Windows launcher. */
async function windowsListenerProcessIdentity(
  port: number,
  launcherIdentity: WindowsProcessIdentity
): Promise<WindowsProcessIdentityLookup> {
  const lookup = await queryWindowsProcessIdentity(
    `$connection = Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort ${port} -ErrorAction Stop | Select-Object -First 1; ` +
      '$process = Get-CimInstance Win32_Process -Filter "ProcessId = $($connection.OwningProcess)" -ErrorAction Stop; ' +
      `$launcher = Get-CimInstance Win32_Process -Filter "ProcessId = ${launcherIdentity.pid}" -ErrorAction Stop; ` +
      '$ancestor = $process; $owned = $false; ' +
      `while ($null -ne $ancestor) { if ([int]$ancestor.ProcessId -eq ${launcherIdentity.pid}) { $owned = $true; break }; ` +
      '$parentId = [int]$ancestor.ParentProcessId; if ($parentId -le 0 -or $parentId -eq [int]$ancestor.ProcessId) { break }; ' +
      '$ancestor = Get-CimInstance Win32_Process -Filter "ProcessId = $parentId" -ErrorAction SilentlyContinue }; ' +
      'if (-not $owned) { throw "Listener is not owned by the proxy launcher" }; ' +
      '$process | Select-Object @{Name="pid";Expression={[int]$_.ProcessId}},' +
      '@{Name="creationDate";Expression={[string]$_.CreationDate}},' +
      '@{Name="executablePath";Expression={[string]$_.ExecutablePath}},' +
      '@{Name="launcherCreationDate";Expression={[string]$launcher.CreationDate}},' +
      '@{Name="launcherExecutablePath";Expression={[string]$launcher.ExecutablePath}} | ConvertTo-Json -Compress'
  );
  if (lookup.status !== 'found') {
    return lookup;
  }
  const identity = lookup.identity as WindowsProcessIdentity & {
    launcherCreationDate?: string;
    launcherExecutablePath?: string;
  };
  if (
    identity.launcherCreationDate !== launcherIdentity.creationDate ||
    identity.launcherExecutablePath !== launcherIdentity.executablePath
  ) {
    return { status: 'failed' };
  }
  return lookup;
}

/** Resolves a Windows process identity by PID for reuse-safe termination. */
async function windowsProcessIdentity(pid: number): Promise<WindowsProcessIdentityLookup> {
  const lookup = await queryWindowsProcessIdentity(
    `$process = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop; ` +
      '$process | Select-Object @{Name="pid";Expression={[int]$_.ProcessId}},' +
      '@{Name="creationDate";Expression={[string]$_.CreationDate}},' +
      '@{Name="executablePath";Expression={[string]$_.ExecutablePath}} | ConvertTo-Json -Compress'
  );
  return lookup.status === 'found' && lookup.identity.pid !== pid ? { status: 'failed' } : lookup;
}

/** Returns whether Node has observed the launcher exit by code or signal. */
function childHasExited(child: ChildProcessWithoutNullStreams): boolean {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  );
}

/** Checks owned process identity before trusting a cached proxy endpoint. */
async function isOwnedProxyRunning(entry: ProxyChildEntry): Promise<boolean> {
  if (process.platform === 'win32') {
    const identity = entry.windowsListenerProcessIdentity;
    if (!identity) {
      return false;
    }
    const lookup = await windowsProcessIdentity(identity.pid);
    return (
      lookup.status === 'found' &&
      lookup.identity.creationDate === identity.creationDate &&
      lookup.identity.executablePath === identity.executablePath
    );
  }
  if (!childHasExited(entry.child)) {
    return true;
  }
  if (!entry.group) {
    return false;
  }
  return false;
}

/** Waits for Azure's banner and a reachable loopback endpoint within the startup deadline. */
function waitForAzureProxyReady({
  child,
  localPort,
  timeoutMs,
  formatError,
}: ProxyReadinessContext): Promise<StartProxyResult> {
  return new Promise(resolve => {
    let settled = false;
    let tail = '';
    let bannerSeen = false;
    let exitFailure: string | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let retryTimer: NodeJS.Timeout | undefined;

    function cleanup() {
      clearTimeout(timer);
      clearTimeout(closeTimer);
      clearTimeout(retryTimer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      child.off('close', onClose);
    }

    function finish(result: StartProxyResult) {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (result.success) {
        child.stdout.on('data', () => {});
      }
      resolve(result);
    }

    async function checkEndpoint() {
      let reachable = false;
      try {
        reachable = await isProxyEndpointReachable(localPort);
      } catch {
        // An unsuccessful connection probe can be retried within the same deadline.
      }
      if (settled || exitFailure) return;
      if (reachable) {
        finish({ success: true });
      } else {
        retryTimer = setTimeout(checkEndpoint, PROXY_READINESS_RETRY_MS);
        retryTimer.unref?.();
      }
    }

    function onData(data: string | Buffer) {
      if (bannerSeen || exitFailure) return;
      const combined = tail + data.toString();
      if (/Start sending kubectl requests/i.test(combined)) {
        bannerSeen = true;
        void checkEndpoint();
        return;
      }
      tail = combined.slice(-READY_MATCH_TAIL_CHARS);
    }

    function onClose() {
      if (exitFailure) {
        finish({ success: false, error: formatError(exitFailure) });
      }
    }

    function onExit(code: number | null, signal: NodeJS.Signals | null) {
      if (exitFailure) return;
      const reason = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
      exitFailure = `Cluster proxy exited before reporting readiness (${reason}).`;
      clearTimeout(timer);
      clearTimeout(retryTimer);
      child.stdout.off('data', onData);
      closeTimer = setTimeout(onClose, PROXY_STDIO_CLOSE_TIMEOUT_MS);
      closeTimer.unref?.();
    }

    function onError(error: Error) {
      if (exitFailure) return;
      finish({
        success: false,
        error: formatError(`Cluster proxy failed before readiness: ${error.message}`),
      });
    }

    const timer = setTimeout(
      () =>
        finish({
          success: false,
          error: formatError(`Cluster proxy did not report readiness within ${timeoutMs}ms.`),
        }),
      timeoutMs
    );
    timer.unref?.();
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
    child.once('close', onClose);
  });
}

/** Azure Connected Kubernetes behavior hosted by the shared proxy lifecycle. */
export const azureConnectedK8sProxyProvider: ManagedProxyProvider<ClusterProxyTarget> = {
  id: 'azure-connectedk8s',
  validateRequest: request => {
    const data = (request ?? {}) as Partial<StartProxyRequest>;
    if (!data.cluster || !data.subscriptionId || !data.resourceGroup) {
      return { error: 'Cluster proxy target is incomplete.' };
    }
    if (
      typeof data.cluster !== 'string' ||
      typeof data.subscriptionId !== 'string' ||
      typeof data.resourceGroup !== 'string' ||
      !SUBSCRIPTION_ID_PATTERN.test(data.subscriptionId) ||
      !RESOURCE_GROUP_PATTERN.test(data.resourceGroup) ||
      !CLUSTER_NAME_PATTERN.test(data.cluster)
    ) {
      return { error: 'Cluster proxy target is invalid.' };
    }
    return {
      target: {
        cluster: data.cluster,
        subscriptionId: data.subscriptionId,
        resourceGroup: data.resourceGroup,
      },
    };
  },
  targetKey: target =>
    JSON.stringify([target.subscriptionId, target.resourceGroup, target.cluster]),
  buildSpawnSpec: (target, localPort, environment) =>
    buildProxySpawnSpec(
      target,
      localPort,
      process.platform,
      windowsSystem32Path('cmd.exe'),
      environment
    ),
  waitUntilReady: waitForAzureProxyReady,
};

/** Adds the bounded Azure CLI diagnostic tail to an actionable startup error. */
function startupError(message: string, entry: ProxyChildEntry): string {
  return entry.stderrTail ? `${message}\n${entry.stderrTail}` : message;
}

/** Signals a proxy child and the daemon process tree it owns. */
async function signalChildEntry(
  entry: ProxyChildEntry,
  signal: NodeJS.Signals
): Promise<'signaled' | 'gone' | 'failed'> {
  const { child, group } = entry;
  const pid = child.pid;
  if (!pid) {
    return 'gone';
  }
  try {
    if (process.platform === 'win32') {
      let targetIdentity = childHasExited(child)
        ? entry.windowsListenerProcessIdentity
        : entry.windowsLauncherProcessIdentity;
      if (!targetIdentity && childHasExited(child) && entry.windowsListenerIdentityLookup) {
        await entry.windowsListenerIdentityLookup;
        targetIdentity = entry.windowsListenerProcessIdentity;
      }
      let targetPid = pid;
      if (targetIdentity) {
        const targetingLauncher = targetIdentity === entry.windowsLauncherProcessIdentity;
        let lookup = await windowsProcessIdentity(targetIdentity.pid);
        if (
          targetingLauncher &&
          (lookup.status === 'absent' ||
            (lookup.status === 'found' &&
              (lookup.identity.creationDate !== targetIdentity.creationDate ||
                lookup.identity.executablePath !== targetIdentity.executablePath)))
        ) {
          if (!childHasExited(child)) {
            return 'failed';
          }
          await entry.windowsListenerIdentityLookup;
          targetIdentity = entry.windowsListenerProcessIdentity;
          if (!targetIdentity) {
            return 'gone';
          }
          lookup = await windowsProcessIdentity(targetIdentity.pid);
        }
        if (lookup.status === 'failed') {
          return 'failed';
        }
        if (lookup.status === 'absent') {
          return targetIdentity === entry.windowsListenerProcessIdentity ? 'gone' : 'failed';
        }
        const currentIdentity = lookup.identity;
        if (
          currentIdentity.creationDate !== targetIdentity.creationDate ||
          currentIdentity.executablePath !== targetIdentity.executablePath
        ) {
          return targetIdentity === entry.windowsListenerProcessIdentity ? 'gone' : 'failed';
        }
        targetPid = currentIdentity.pid;
      } else if (childHasExited(child)) {
        return 'gone';
      }
      const killer = spawn(
        windowsSystem32Path('taskkill.exe'),
        ['/pid', String(targetPid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' }
      );
      return new Promise<'signaled' | 'gone' | 'failed'>(resolve => {
        let settled = false;
        const finish = (result: 'signaled' | 'gone' | 'failed') => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          killer.off('exit', onExit);
          killer.off('error', onError);
          resolve(result);
        };
        const onExit = async (code: number | null) => {
          if (code === 0) {
            finish('signaled');
            return;
          }
          const afterKill = await windowsProcessIdentity(targetPid);
          finish(afterKill.status === 'absent' ? 'gone' : 'failed');
        };
        const onError = () => finish('failed');
        const timer = setTimeout(() => {
          killer.kill?.();
          finish('failed');
        }, PROXY_TERMINATION_TIMEOUT_MS);
        timer.unref?.();
        killer.once('exit', onExit);
        killer.once('error', onError);
      });
    } else if (group) {
      if (childHasExited(child)) {
        return 'gone';
      }
      process.kill(-pid, signal);
      return 'signaled';
    }
    return child.kill(signal) ? 'signaled' : 'failed';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return 'gone';
    }
    console.error(`[AKS][main] failed to ${signal} proxy pid ${pid}:`, error);
    return 'failed';
  }
}

/** Observes early exits and starts a bounded wait once signaling has completed. */
function waitForChildExit(child: ChildProcessWithoutNullStreams): {
  promise: Promise<boolean>;
  startDeadline: () => void;
  cancel: () => void;
} {
  let finish!: (exited: boolean) => void;
  let startDeadline!: () => void;
  const promise = new Promise<boolean>(resolve => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    finish = exited => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    startDeadline = () => {
      if (settled || timer) return;
      timer = setTimeout(() => finish(false), PROXY_TERMINATION_TIMEOUT_MS);
      timer.unref?.();
    };
    child.once('exit', onExit);
    child.once('error', onExit);
    if (childHasExited(child)) onExit();
  });
  return { promise, startDeadline, cancel: () => finish(false) };
}

/** Signals a proxy tree and reports whether its child terminated. */
async function terminateChildEntryOnce(entry: ProxyChildEntry): Promise<boolean> {
  if (entry.windowsLauncherIdentityLookup) {
    await entry.windowsLauncherIdentityLookup;
  }
  if (
    process.platform === 'win32' &&
    childHasExited(entry.child) &&
    entry.windowsListenerIdentityLookup
  ) {
    await entry.windowsListenerIdentityLookup;
  }
  const { child } = entry;
  const launcherExited = childHasExited(child);
  if (process.platform !== 'win32' && !entry.group && launcherExited) {
    proxyChildren.delete(entry);
    return true;
  }

  const exitWait = launcherExited ? undefined : waitForChildExit(child);
  const signalResult = await signalChildEntry(entry, 'SIGKILL');
  if (signalResult === 'gone') {
    exitWait?.cancel();
    proxyChildren.delete(entry);
    return true;
  }
  if (signalResult === 'failed') {
    exitWait?.cancel();
    if (entry.releaseOnTerminationFailure) {
      proxyChildren.delete(entry);
    }
    return false;
  }
  if (!exitWait) {
    proxyChildren.delete(entry);
    return true;
  }

  exitWait.startDeadline();
  const exited = await exitWait.promise;
  if (exited || entry.releaseOnTerminationFailure) {
    proxyChildren.delete(entry);
  }
  return exited;
}

/** Coalesces concurrent attempts to terminate the same proxy tree. */
function terminateChildEntry(entry: ProxyChildEntry, releaseOnFailure = false): Promise<boolean> {
  entry.releaseOnTerminationFailure ||= releaseOnFailure;
  if (entry.termination) {
    return entry.termination;
  }
  entry.termination = (async () => {
    try {
      return await terminateChildEntryOnce(entry);
    } finally {
      entry.termination = undefined;
      entry.releaseOnTerminationFailure = undefined;
    }
  })();
  return entry.termination;
}

/** Starts and tracks one validated proxy process. */
async function startProxy<TTarget extends ManagedProxyTarget>(
  provider: ManagedProxyProvider<TTarget>,
  target: TTarget,
  port: number,
  getEnvironment: () => Promise<NodeJS.ProcessEnv>,
  authorizationError: () => string | undefined
): Promise<ProxyStart> {
  let spec: ProxySpawnSpec;
  let child: ChildProcessWithoutNullStreams;
  try {
    if (isShuttingDown) {
      return { result: { success: false, error: 'The app is shutting down.' } };
    }
    const env = sanitizeProxyEnvironment({
      ...(await getEnvironment()),
      PYTHONUNBUFFERED: '1',
    });
    const invalidAuthorization = authorizationError();
    if (invalidAuthorization) {
      return { result: { success: false, error: invalidAuthorization } };
    }
    const executablePaths = Object.entries(env)
      .filter(([name]) => name.toLowerCase() === 'path')
      .map(([, value]) => value);
    if (executablePaths.length === 0 || executablePaths.every(value => !value)) {
      throw new Error('The cluster proxy executable search path is empty.');
    }
    if (isShuttingDown) {
      return { result: { success: false, error: 'The app is shutting down.' } };
    }
    spec = await provider.buildSpawnSpec(target, port, env);
    const revokedAuthorization = authorizationError();
    if (revokedAuthorization) {
      return { result: { success: false, error: revokedAuthorization } };
    }
    if (isShuttingDown) {
      return { result: { success: false, error: 'The app is shutting down.' } };
    }
    let command = spec.command;
    let args = spec.args;
    let environment = env;
    if (
      process.platform !== 'win32' &&
      provider.id === 'azure-connectedk8s' &&
      spec.options.detached
    ) {
      command = process.execPath;
      args = ['-e', POSIX_AZURE_SUPERVISOR_SCRIPT, spec.command, ...spec.args];
      environment = { ...env, ELECTRON_RUN_AS_NODE: '1' };
    }
    child = spawn(command, args, {
      ...spec.options,
      env: environment,
    }) as ChildProcessWithoutNullStreams;
  } catch (error) {
    return {
      result: {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }

  const entry: ProxyChildEntry = {
    child,
    group: !!spec.options.detached,
    providerId: provider.id,
    targetKey: proxyTargetKey(provider, target),
    target,
    port,
    stderrTail: '',
  };
  proxyChildren.add(entry);
  if (process.platform === 'win32' && child.pid) {
    entry.windowsLauncherIdentityLookup = windowsProcessIdentity(child.pid).then(lookup => {
      if (lookup.status === 'found') {
        entry.windowsLauncherProcessIdentity = lookup.identity;
      }
    });
  }
  if (isShuttingDown) {
    await terminateChildEntry(entry, true);
    return { result: { success: false, error: 'The app is shutting down.' } };
  }
  child.stderr.on('data', data => {
    entry.stderrTail = (entry.stderrTail + data.toString()).slice(-STDERR_TAIL_CHARS);
  });
  if (!entry.group && process.platform !== 'win32') {
    const untrack = () => proxyChildren.delete(entry);
    child.once('exit', untrack);
    child.once('error', untrack);
  }

  if (child.pid) {
    return { result: { success: true }, entry };
  }

  return new Promise(resolve => {
    const onSpawn = () => {
      child.off('error', onError);
      resolve({ result: { success: true }, entry });
    };
    const onError = (error: Error) => {
      child.off('spawn', onSpawn);
      proxyChildren.delete(entry);
      resolve({ result: { success: false, error: error.message } });
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

/**
 * Kills all proxies and their shared daemon when the desktop app quits.
 *
 * @returns A promise that settles after every tracked proxy tree terminates.
 */
export async function killAllProxies(): Promise<void> {
  isShuttingDown = true;
  await Promise.all([...proxyChildren].map(entry => terminateChildEntry(entry, true)));
}

/**
 * Registers a capability-protected IPC handler for one managed proxy provider.
 *
 * Provider adapters own request validation, target identity, process arguments,
 * and readiness. The shared lifecycle owns serialization, ports, replacement,
 * diagnostics, failure cleanup, and application shutdown.
 *
 * @param ipcMain - Electron IPC registrar.
 * @param channel - Provider-specific invocation channel.
 * @param capabilitySecret - Unpredictable capability granted to authorized callers.
 * @param provider - Main-process provider behavior.
 * @param getEnvironment - Resolves the user's shell environment.
 * @returns Nothing.
 */
export function setupManagedProxyHandler<TTarget extends ManagedProxyTarget>(
  ipcMain: Electron.IpcMain,
  channel: string,
  capabilitySecret: string | (() => string),
  provider: ManagedProxyProvider<TTarget>,
  getEnvironment: () => Promise<NodeJS.ProcessEnv>,
  authorizeEvent: (event: Electron.IpcMainInvokeEvent) => boolean = () => true
): void {
  isShuttingDown = false;

  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, async (event, request): Promise<StartProxyResult> => {
    const data = (request ?? {}) as { capabilitySecret?: unknown };
    const requestedCapability = data.capabilitySecret;
    const authorizationError = () => {
      if (!authorizeEvent(event)) {
        return 'Cluster proxy caller is invalid.';
      }
      const currentCapability =
        typeof capabilitySecret === 'function' ? capabilitySecret() : capabilitySecret;
      if (requestedCapability !== currentCapability) {
        return 'Cluster proxy capability is invalid.';
      }
    };
    const invalidAuthorization = authorizationError();
    if (invalidAuthorization) {
      return { success: false, error: invalidAuthorization };
    }
    const validation = provider.validateRequest(request);
    if (!validation.target) {
      return { success: false, error: validation.error ?? 'Cluster proxy target is invalid.' };
    }
    if (isShuttingDown) {
      return { success: false, error: 'The app is shutting down.' };
    }

    const target = validation.target;
    const targetKey = proxyTargetKey(provider, target);
    const startKey = JSON.stringify([targetKey, requestedCapability]);
    const existingStart = startingProxies.get(target.cluster);
    if (existingStart?.startKey === startKey) {
      return existingStart.promise;
    }
    const started = proxyStartQueue.then(async () => {
      let invalidAuthorization = authorizationError();
      if (invalidAuthorization) {
        return { success: false, error: invalidAuthorization };
      }
      const sameClusterEntries = liveChildrenForCluster(target.cluster);
      const exactTarget = liveChildForTarget(provider, target);
      const reusableTarget =
        exactTarget?.readyResult?.success &&
        (await isOwnedProxyRunning(exactTarget)) &&
        (await isProxyEndpointReachable(exactTarget.port))
          ? exactTarget
          : undefined;
      for (const entry of sameClusterEntries) {
        invalidAuthorization = authorizationError();
        if (invalidAuthorization) {
          return { success: false, error: invalidAuthorization };
        }
        if (entry === reusableTarget) {
          continue;
        }
        invalidAuthorization = authorizationError();
        if (invalidAuthorization) {
          return { success: false, error: invalidAuthorization };
        }
        if (!(await terminateChildEntry(entry))) {
          return {
            success: false,
            error: 'The previous cluster proxy could not be terminated.',
          };
        }
      }
      if (reusableTarget) {
        return reusableTarget.readyResult!;
      }

      const port = await nextProxyPort();
      if (!port) {
        return { success: false, error: 'No local port pair is available for the cluster proxy.' };
      }
      const proxyStart = await startProxy(
        provider,
        target,
        port,
        getEnvironment,
        authorizationError
      );
      if (!proxyStart.result.success || !proxyStart.entry) {
        return proxyStart.result;
      }

      const entry = proxyStart.entry;
      let result: StartProxyResult;
      try {
        result = await provider.waitUntilReady({
          child: entry.child,
          localPort: port,
          timeoutMs: PROXY_READY_TIMEOUT_MS,
          formatError: message => startupError(message, entry),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = {
          success: false,
          error: startupError(`Cluster proxy readiness failed: ${message}`, entry),
        };
      }
      try {
        if (result.success) {
          if (process.platform === 'win32') {
            await entry.windowsLauncherIdentityLookup;
            const launcherIdentity = entry.windowsLauncherProcessIdentity;
            const listenerIdentityLookup = launcherIdentity
              ? windowsListenerProcessIdentity(port, launcherIdentity)
              : Promise.resolve<WindowsProcessIdentityLookup>({ status: 'failed' });
            entry.windowsListenerIdentityLookup = listenerIdentityLookup.then(lookup => {
              if (lookup.status === 'found') {
                entry.windowsListenerProcessIdentity = lookup.identity;
              }
              return lookup;
            });
            const lookup = await entry.windowsListenerIdentityLookup;
            if (lookup.status !== 'found') {
              result = {
                success: false,
                error: startupError(
                  'Cluster proxy listener process could not be identified.',
                  entry
                ),
              };
            }
          }
          if (result.success) {
            invalidAuthorization = authorizationError();
            if (invalidAuthorization) {
              result = { success: false, error: invalidAuthorization };
            } else {
              entry.readyResult = result;
            }
          }
        }
      } catch (error) {
        result = {
          success: false,
          error: startupError(
            `Cluster proxy startup failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
            entry
          ),
        };
      } finally {
        if (!result.success && proxyChildren.has(entry)) {
          await terminateChildEntry(entry, process.platform === 'win32');
        }
      }
      return result;
    });
    startingProxies.set(target.cluster, { startKey, promise: started });
    proxyStartQueue = started.then(() => undefined).catch(() => undefined);

    try {
      return await started;
    } finally {
      if (startingProxies.get(target.cluster)?.promise === started) {
        startingProxies.delete(target.cluster);
      }
    }
  });
}

/**
 * Registers the capability-protected cluster proxy IPC handler.
 *
 * @param mainWindow - Desktop window owning the authorized renderer.
 * @param ipcMain - Electron IPC registrar.
 * @param capabilitySecret - Secret injected only into the AKS Desktop plugin.
 * @param getEnvironment - Resolves the user's shell environment.
 * @returns Nothing.
 */
export function setupProxyHandlers(
  mainWindow: BrowserWindow,
  ipcMain: Electron.IpcMain,
  capabilitySecret: string | (() => string),
  getEnvironment: () => Promise<NodeJS.ProcessEnv>,
  authorizeEvent?: (event: Electron.IpcMainInvokeEvent) => boolean
): void {
  void mainWindow;
  setupManagedProxyHandler(
    ipcMain,
    'start-cluster-proxy',
    capabilitySecret,
    azureConnectedK8sProxyProvider,
    getEnvironment,
    authorizeEvent
  );
}
