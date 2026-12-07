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

import { type ChildProcessWithoutNullStreams, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { withBackendMemoryDefaults } from './backendMemory';
import { getAdminSettingsName, getAdminSettingsPath } from './settings';

const WINDOWS_POLICY_KEY = String.raw`Software\Policies`;
const MACOS_POLICY_DOMAIN = 'com.microsoft.Headlamp';
const POLICY_VALUE = 'PolicyJSON';
const POLICY_COMMAND_TIMEOUT_MS = 5000;
const DEFAULT_WINDOWS_SYSTEM_ROOT = 'C:\\Windows';
const WINDOWS_POWERSHELL = 'powershell.exe';

type PolicyCommandResult = { stdout: Buffer | string; stderr: Buffer | string };
type PolicyCommandRunner = (
  file: string,
  args: string[],
  options: {
    encoding: 'buffer';
    maxBuffer: number;
    stdio: ['ignore', 'pipe', 'pipe'];
    timeout: number;
    windowsHide?: boolean;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
  }
) => Promise<PolicyCommandResult>;

type PolicySource = 'windows-registry' | 'macos-managed-preferences' | 'managed-file';
type PolicyValueSource = 'command-line' | 'environment' | PolicySource | 'default';
export type BackendPolicyCommandLine = Partial<
  Record<'cache-enabled' | 'watch-plugins-changes', boolean> &
    Record<
      | 'default-dark-theme'
      | 'default-light-theme'
      | 'force-theme'
      | 'log-level'
      | 'node-shell-image'
      | 'node-shell-namespace'
      | 'pod-debug-image',
      string
    >
>;

type BackendSpawner = (
  command: string,
  args: string[],
  options: {
    detached: true;
    windowsHide: true;
    env: NodeJS.ProcessEnv;
  }
) => ChildProcessWithoutNullStreams;

export interface ManagedPolicy {
  source?: PolicySource;
  adminSettingsPath?: string;
  backend: Record<string, unknown>;
}

export interface PolicyDiagnostic {
  key: string;
  source: PolicyValueSource;
}

const BACKEND_POLICY_TYPES: Record<string, 'boolean' | 'number' | 'string'> = {
  'cache-enabled': 'boolean',
  'default-dark-theme': 'string',
  'default-light-theme': 'string',
  'force-theme': 'string',
  'log-level': 'string',
  'node-shell-image': 'string',
  'node-shell-namespace': 'string',
  'pod-debug-image': 'string',
  'watch-plugins-changes': 'boolean',
};

function parsePolicy(raw: string, decodeManagedString = false): Record<string, any> | undefined {
  try {
    let parsed = JSON.parse(raw.trim());
    if (decodeManagedString && typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const execFileAsync = promisify(execFile) as PolicyCommandRunner;

async function windowsSystemRoot(run: PolicyCommandRunner): Promise<string> {
  try {
    // With PATH empty, Windows resolves this basename through its OS search
    // directories before user-controlled paths, independent of the drive.
    const result = await run(
      WINDOWS_POWERSHELL,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Environment]::GetFolderPath([Environment+SpecialFolder]::Windows)',
      ],
      {
        encoding: 'buffer',
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: POLICY_COMMAND_TIMEOUT_MS,
        windowsHide: true,
        env: {
          PATH: '',
        },
        cwd: path.win32.dirname(process.execPath),
      }
    );
    const candidate = path.win32.normalize(decodeCommandOutput(result.stdout).trim());
    if (/^[a-z]:\\windows$/i.test(candidate)) {
      return candidate;
    }
  } catch {
    // The fixed canonical root remains trusted when the OS API lookup is unavailable.
  }
  return DEFAULT_WINDOWS_SYSTEM_ROOT;
}

function decodeCommandOutput(output: Buffer | string): string {
  if (typeof output === 'string') {
    return output.replace(/^\uFEFF/, '');
  }

  if (output[0] === 0xff && output[1] === 0xfe) {
    return output.subarray(2).toString('utf16le');
  }
  if (output[0] === 0xfe && output[1] === 0xff) {
    return output.subarray(2).swap16().toString('utf16le');
  }

  const sample = output.subarray(0, 128);
  const oddNulls = sample.filter((_, index) => index % 2 === 1 && sample[index] === 0).length;
  const evenNulls = sample.filter((_, index) => index % 2 === 0 && sample[index] === 0).length;
  if (oddNulls > 1 && oddNulls > evenNulls) {
    return output.toString('utf16le').replace(/^\uFEFF/, '');
  }
  if (evenNulls > 1 && evenNulls > oddNulls) {
    return Buffer.from(output)
      .swap16()
      .toString('utf16le')
      .replace(/^\uFEFF/, '');
  }
  return output.toString('utf8').replace(/^\uFEFF/, '');
}

function registryPathForOutput(registryPath: string): string {
  return registryPath.toLowerCase().replace(/^hklm\\/, 'hkey_local_machine\\');
}

function hasRegistryPath(output: string, registryPath: string): boolean {
  const expected = registryPathForOutput(registryPath);
  return output.split(/\r?\n/).some(line => line.trim().toLowerCase() === expected);
}

function hasRegistryValue(output: string, valueName: string): boolean {
  return output.split(/\r?\n/).some(line => {
    const value = line.trimStart();
    return (
      value.toLowerCase() === valueName.toLowerCase() ||
      value.toLowerCase().startsWith(`${valueName.toLowerCase()} `) ||
      value.toLowerCase().startsWith(`${valueName.toLowerCase()}\t`)
    );
  });
}

function parseRegistryStringValue(output: string, valueName = POLICY_VALUE): string {
  const lines = output.split(/\r?\n/);
  const marker = new RegExp(`^\\s*${valueName}\\s+(REG_[A-Z_]+)\\s*(.*)$`, 'i');
  const lineIndex = lines.findIndex(line => marker.test(line));
  if (lineIndex === -1) {
    throw new Error(`Windows managed ${valueName} could not be read`);
  }

  const match = lines[lineIndex].match(marker)!;
  if (match[1].toUpperCase() !== 'REG_SZ' && match[1].toUpperCase() !== 'REG_EXPAND_SZ') {
    throw new Error(`Windows managed ${valueName} must be a string registry value`);
  }
  return [match[2], ...lines.slice(lineIndex + 1)].join('\n').trim();
}

async function readWindowsPolicy(
  run: PolicyCommandRunner,
  systemRoot: string,
  productName: string
): Promise<Record<string, any> | undefined> {
  const regPath = path.win32.join(systemRoot, 'System32', 'reg.exe');
  const parentPath = `HKLM\\${WINDOWS_POLICY_KEY}`;
  const registryPath = `${parentPath}\\${getAdminSettingsName(productName)}`;
  const options = {
    encoding: 'buffer' as const,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    timeout: POLICY_COMMAND_TIMEOUT_MS,
    windowsHide: true,
  };

  const parentResult = await run(regPath, ['query', parentPath, '/reg:64'], options);
  const parentOutput = decodeCommandOutput(parentResult.stdout);
  if (!hasRegistryPath(parentOutput, registryPath)) {
    return undefined;
  }

  const keyResult = await run(regPath, ['query', registryPath, '/reg:64'], options);
  const keyOutput = decodeCommandOutput(keyResult.stdout);
  if (!hasRegistryValue(keyOutput, POLICY_VALUE)) {
    return undefined;
  }

  const valueResult = await run(
    regPath,
    ['query', registryPath, '/v', POLICY_VALUE, '/reg:64'],
    options
  );
  const rawPolicy = parseRegistryStringValue(decodeCommandOutput(valueResult.stdout));
  const policy = parsePolicy(rawPolicy, true);
  if (!policy) {
    throw new Error('Windows managed PolicyJSON must contain a JSON object');
  }
  return policy;
}

async function readWindowsProgramData(
  run: PolicyCommandRunner,
  systemRoot: string
): Promise<string> {
  const regPath = path.win32.join(systemRoot, 'System32', 'reg.exe');
  const options = {
    encoding: 'buffer' as const,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    timeout: POLICY_COMMAND_TIMEOUT_MS,
    windowsHide: true,
  };
  const result = await run(
    regPath,
    [
      'query',
      String.raw`HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList`,
      '/v',
      'ProgramData',
      '/reg:64',
    ],
    options
  );
  try {
    const rawPath = parseRegistryStringValue(decodeCommandOutput(result.stdout), 'ProgramData');
    const systemDrive = systemRoot.slice(0, 2);
    const expanded = rawPath
      .replace(/%SystemRoot%/gi, systemRoot)
      .replace(/%SystemDrive%/gi, systemDrive);
    if (/^[a-z]:\\/i.test(expanded) && !/%[^%]+%/.test(expanded)) {
      return path.win32.normalize(expanded);
    }
  } catch {
    // Fall through to the trusted canonical location for the resolved system drive.
  }
  return path.win32.join(systemRoot.slice(0, 2) + '\\', 'ProgramData');
}

function decodeXMLText(value: string): string {
  return value.replace(/&(?:#x[0-9a-f]+|#\d+|amp|apos|gt|lt|quot);/gi, entity => {
    if (entity.startsWith('&#x')) {
      return String.fromCodePoint(Number.parseInt(entity.slice(3, -1), 16));
    }
    if (entity.startsWith('&#')) {
      return String.fromCodePoint(Number.parseInt(entity.slice(2, -1), 10));
    }
    return (
      {
        '&amp;': '&',
        '&apos;': "'",
        '&gt;': '>',
        '&lt;': '<',
        '&quot;': '"',
      }[entity.toLowerCase()] ?? entity
    );
  });
}

function readPlistString(plist: string, key: string): string | undefined {
  if (!/<plist(?:\s|>)[\s\S]*<\/plist\s*>/i.test(plist)) {
    throw new Error('macOS managed preferences could not be parsed');
  }
  const keyPattern = /<key>([\s\S]*?)<\/key\s*>/gi;
  let match: RegExpExecArray | null;
  while ((match = keyPattern.exec(plist))) {
    if (decodeXMLText(match[1]).trim() !== key) {
      continue;
    }
    const remainder = plist.slice(keyPattern.lastIndex);
    const emptyString = remainder.match(/^\s*<string\s*\/>/i);
    if (emptyString) {
      return '';
    }
    const value = remainder.match(/^\s*<string(?:\s[^>]*)?>([\s\S]*?)<\/string\s*>/i);
    if (!value) {
      throw new Error('macOS managed PolicyJSON must be a string preference value');
    }
    return decodeXMLText(value[1]);
  }
  return undefined;
}

async function readMacOSPolicy(
  run: PolicyCommandRunner,
  appId: string,
  managedPaths?: string[]
): Promise<Record<string, any> | undefined> {
  const domain = appId || MACOS_POLICY_DOMAIN;
  const options = {
    encoding: 'buffer' as const,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    timeout: POLICY_COMMAND_TIMEOUT_MS,
  };
  const paths = managedPaths ?? [
    `/Library/Managed Preferences/${domain}.plist`,
    `/Library/Managed Preferences/${os.userInfo().username}/${domain}.plist`,
  ];
  for (const filename of paths) {
    if (!fs.existsSync(filename)) {
      continue;
    }
    const result = await run('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', filename], options);
    const rawPolicy = readPlistString(decodeCommandOutput(result.stdout), POLICY_VALUE);
    if (rawPolicy === undefined) {
      continue;
    }
    const policy = parsePolicy(rawPolicy, true);
    if (!policy) {
      throw new Error('macOS managed PolicyJSON must contain a JSON object');
    }
    return policy;
  }
  return undefined;
}

function readPolicyFile(filename: string): {
  exists: boolean;
  policy?: Record<string, any>;
} {
  try {
    return { exists: true, policy: parsePolicy(fs.readFileSync(filename, 'utf8')) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false };
    }
    throw error;
  }
}

function writeAdminSettings(
  policy: Record<string, any>,
  sourcePath: string | undefined,
  userDataPath: string
): string | undefined {
  if (sourcePath) {
    return sourcePath;
  }
  const adminSettings = { ...policy };
  delete adminSettings.backend;
  if (Object.keys(adminSettings).length === 0) {
    return undefined;
  }
  fs.mkdirSync(userDataPath, { recursive: true });
  const filename = path.join(userDataPath, 'managed-policy-settings.json');
  fs.writeFileSync(filename, JSON.stringify(adminSettings), { encoding: 'utf8', mode: 0o600 });
  return filename;
}

export async function loadManagedPolicy(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  userDataPath: string;
  run?: PolicyCommandRunner;
  productName?: string;
  appId?: string;
  macosManagedPreferencePaths?: string[];
}): Promise<ManagedPolicy> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? execFileAsync;
  const productName = options.productName ?? 'Headlamp';
  let policy: Record<string, any> | undefined;
  let source: PolicySource | undefined;
  let invalidSourcePath: string | undefined;
  const systemRoot =
    platform === 'win32' ? await windowsSystemRoot(run) : DEFAULT_WINDOWS_SYSTEM_ROOT;

  if (platform === 'win32') {
    policy = await readWindowsPolicy(run, systemRoot, productName);
    source = policy ? 'windows-registry' : undefined;
  } else if (platform === 'darwin') {
    policy = await readMacOSPolicy(
      run,
      options.appId ?? MACOS_POLICY_DOMAIN,
      options.macosManagedPreferencePaths
    );
    source = policy ? 'macos-managed-preferences' : undefined;
  }

  if (!policy) {
    const managedPath = getAdminSettingsPath(
      platform,
      {
        HEADLAMP_ADMIN_SETTINGS: undefined,
        ProgramData:
          platform === 'win32' ? await readWindowsProgramData(run, systemRoot) : undefined,
      },
      productName
    );
    if (managedPath) {
      const fileResult = readPolicyFile(managedPath);
      const filePolicy = fileResult.policy;
      if (fileResult.exists) {
        policy = filePolicy ?? {};
        source = 'managed-file';
        invalidSourcePath = filePolicy ? undefined : managedPath;
      }
    }
  }

  if (!policy && env.HEADLAMP_ADMIN_SETTINGS) {
    const explicitPath = env.HEADLAMP_ADMIN_SETTINGS;
    const explicitResult = readPolicyFile(explicitPath);
    if (explicitResult.exists) {
      policy = explicitResult.policy ?? {};
      source = 'managed-file';
      invalidSourcePath = explicitResult.policy ? undefined : explicitPath;
    }
  }

  if (!policy) {
    return { backend: {} };
  }

  return {
    source,
    adminSettingsPath: writeAdminSettings(policy, invalidSourcePath, options.userDataPath),
    backend:
      policy.backend !== null &&
      typeof policy.backend === 'object' &&
      !Array.isArray(policy.backend)
        ? policy.backend
        : {},
  };
}

function environmentName(key: string): string {
  return `HEADLAMP_CONFIG_${key.replaceAll('-', '_').toUpperCase()}`;
}

function hasCommandLineValue(
  args: string[],
  key: string,
  expectedType: 'boolean' | 'number' | 'string'
): boolean {
  return args.some((value, index) => {
    if (
      value === `--${key}` ||
      value.startsWith(`--${key}=`) ||
      (expectedType === 'boolean' && value === `--no-${key}`)
    ) {
      return true;
    }
    return index > 0 && args[index - 1] === `--${key}`;
  });
}

/**
 * Applies allowlisted backend defaults. Explicit command-line and environment
 * values are intentional user overrides, so managed policy is not an
 * enforcement boundary for settings in the backend allowlist.
 */
export function applyManagedBackendPolicy(
  policy: ManagedPolicy,
  environment: NodeJS.ProcessEnv,
  commandLine: string[]
): { environment: NodeJS.ProcessEnv; diagnostics: PolicyDiagnostic[] } {
  const result = { ...environment };
  const diagnostics: PolicyDiagnostic[] = [];

  for (const [key, expectedType] of Object.entries(BACKEND_POLICY_TYPES)) {
    const envName = environmentName(key);
    let source: PolicyValueSource = 'default';
    if (hasCommandLineValue(commandLine, key, expectedType)) {
      source = 'command-line';
    } else if (environment[envName] !== undefined) {
      source = 'environment';
    } else if (typeof policy.backend[key] === expectedType) {
      result[envName] = String(policy.backend[key]);
      source = policy.source ?? 'managed-file';
    }
    diagnostics.push({ key: `backend.${key}`, source });
  }

  if (policy.adminSettingsPath && policy.source) {
    diagnostics.push({ key: 'settings', source: policy.source });
  }
  return { environment: result, diagnostics };
}

export function backendPolicyCommandLine(
  commandLine: string[],
  values: BackendPolicyCommandLine
): string[] {
  const result = [...commandLine];
  for (const key of Object.keys(BACKEND_POLICY_TYPES)) {
    const camelCaseKey = key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    const value =
      values[key as keyof BackendPolicyCommandLine] ??
      (values as Record<string, unknown>)[camelCaseKey];
    if (value !== undefined) {
      result.push(`--${key}=${String(value)}`);
    }
  }
  return result;
}

export function spawnBackendWithManagedPolicy(
  spawn: BackendSpawner,
  executable: string,
  commandLine: string[],
  commandLineValues: BackendPolicyCommandLine,
  policy: ManagedPolicy,
  environment: NodeJS.ProcessEnv
): {
  process: ChildProcessWithoutNullStreams;
  commandLine: string[];
  diagnostics: PolicyDiagnostic[];
} {
  const args = backendPolicyCommandLine(commandLine, commandLineValues);
  const result = applyManagedBackendPolicy(policy, environment, args);
  return {
    process: spawn(executable, args, {
      detached: true,
      windowsHide: true,
      env: withBackendMemoryDefaults(result.environment),
    }),
    commandLine: args,
    diagnostics: result.diagnostics,
  };
}

export function logPolicyDiagnostics(diagnostics: PolicyDiagnostic[]): void {
  for (const diagnostic of diagnostics) {
    console.info(`[managed-policy] ${diagnostic.key}: ${diagnostic.source}`);
  }
}
