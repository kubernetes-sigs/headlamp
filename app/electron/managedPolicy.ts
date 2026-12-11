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

const MACOS_POLICY_DOMAIN = 'com.microsoft.Headlamp';
const POLICY_VALUE = 'PolicyJSON';
const POLICY_COMMAND_TIMEOUT_MS = 5000;
const DEFAULT_WINDOWS_PROGRAM_DATA = 'C:\\ProgramData';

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
  /** Source selected by managed-policy discovery. */
  source?: PolicySource;
  /** Browser settings file to pass to the backend, when one is materialized. */
  adminSettingsPath?: string;
  /** Allowlisted backend values read from the selected policy. */
  backend: Record<string, unknown>;
}

export interface PolicyDiagnostic {
  /** Canonical setting key reported to the caller. */
  key: string;
  /** Highest-precedence source selected for the key. */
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

/**
 * Returns the packaged or PATH-resolved headlamp-server executable.
 * @returns The executable path passed to the policy subprocess.
 */
function defaultBackendExecutable(): string {
  return process.resourcesPath
    ? path.join(process.resourcesPath, 'headlamp-server')
    : 'headlamp-server';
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

/**
 * Reads the branded Windows machine policy through the native helper.
 * @param run - Process runner used for the helper invocation.
 * @param backendExecutable - Path to headlamp-server.
 * @param productName - Product name from application metadata.
 * @returns Parsed policy and the helper-selected ProgramData path.
 * @throws When the helper fails or returns malformed policy data.
 */
async function readWindowsMachinePolicy(
  run: PolicyCommandRunner,
  backendExecutable: string,
  productName: string
): Promise<{ policy?: Record<string, any>; programData: string }> {
  const options = {
    encoding: 'buffer' as const,
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    timeout: POLICY_COMMAND_TIMEOUT_MS,
    windowsHide: true,
  };
  const result = await run(
    backendExecutable,
    ['read-windows-policy', getAdminSettingsName(productName)],
    options
  );
  const parsed = parsePolicy(decodeCommandOutput(result.stdout));
  if (!parsed) {
    throw new Error('Windows managed policy helper returned invalid output');
  }

  const programData =
    typeof parsed.programData === 'string' &&
    /^[a-z]:\\/i.test(parsed.programData) &&
    !/%[^%]+%/.test(parsed.programData)
      ? path.win32.normalize(parsed.programData)
      : DEFAULT_WINDOWS_PROGRAM_DATA;

  if (parsed.invalidType === true) {
    throw new Error(`Windows managed ${POLICY_VALUE} must be a string registry value`);
  }

  if (parsed.found !== true) {
    return { programData };
  }

  if (typeof parsed.rawPolicy !== 'string') {
    throw new Error(`Windows managed ${POLICY_VALUE} must be a string registry value`);
  }

  const policy = parsePolicy(parsed.rawPolicy, true);
  if (!policy) {
    throw new Error('Windows managed PolicyJSON must contain a JSON object');
  }
  return { policy, programData };
}

function decodeXMLText(value: string): string {
  return value.replace(/&(?:#x[0-9a-f]+|#\d+|amp|apos|gt|lt|quot);/gi, entity => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('&#x')) {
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
      }[lower] ?? entity
    );
  });
}

/**
 * Reads a top-level PolicyJSON string from a plist document.
 * @param plist - XML plist returned by plutil.
 * @param key - Top-level string preference to locate.
 * @returns The decoded value, or undefined when the key is absent.
 * @throws When the plist is malformed or PolicyJSON is not a string.
 */
function readPlistString(plist: string, key: string): string | undefined {
  if (!/<plist(?:\s|>)[\s\S]*<\/plist\s*>/i.test(plist)) {
    throw new Error('macOS managed preferences could not be parsed');
  }
  const sanitized = plist.replace(/<!--[\s\S]*?-->/g, '');
  const tokenPattern =
    /<dict(?:\s[^>]*)?\/>|<dict(?:\s[^>]*)?>|<\/dict\s*>|<key>([\s\S]*?)<\/key\s*>/gi;
  let dictDepth = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(sanitized))) {
    const token = match[0].toLowerCase();
    if (token.startsWith('<dict') && token.endsWith('/>')) {
      continue;
    }
    if (token.startsWith('<dict')) {
      dictDepth += 1;
      continue;
    }
    if (token.startsWith('</dict')) {
      dictDepth = Math.max(0, dictDepth - 1);
      continue;
    }
    if (dictDepth !== 1) {
      continue;
    }
    if (decodeXMLText(match[1]).trim() !== key) {
      continue;
    }
    const remainder = sanitized.slice(tokenPattern.lastIndex);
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

/**
 * Reads the first valid macOS managed PolicyJSON preference.
 * @param run - Process runner used to invoke plutil.
 * @param appId - Managed-preference application identifier.
 * @param managedPaths - Optional explicit plist paths for deterministic tests.
 * @returns A parsed policy object, or undefined when no policy is present.
 * @throws On inaccessible files, command failures, or malformed policies.
 */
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
    `/Library/Managed Preferences/${os.userInfo().username}/${domain}.plist`,
    `/Library/Managed Preferences/${domain}.plist`,
  ];
  for (const filename of paths) {
    try {
      fs.statSync(filename);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        continue;
      }
      throw error;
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

/**
 * Reads an explicit policy file with fail-closed semantics.
 * @param filename - Managed policy JSON file path.
 * @returns Existence plus a parsed object, or undefined for invalid content.
 * @throws On filesystem errors other than a missing file.
 */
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

/**
 * Materializes browser-visible administrator settings outside the secret-capable path.
 * @param policy - Parsed managed policy containing backend and browser settings.
 * @param sourcePath - Original path to preserve when validation must fail in the backend.
 * @param userDataPath - Product user-data directory for materialized settings.
 * @returns The backend settings argument, or undefined when no browser settings exist.
 */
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

/**
 * Loads machine policy and file fallbacks in platform-specific precedence order.
 * @param options - Platform, paths, command runner, and product metadata.
 * @returns The selected managed policy and backend-only values.
 * @throws On access errors or malformed configured policy values.
 */
export async function loadManagedPolicy(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  userDataPath: string;
  run?: PolicyCommandRunner;
  productName?: string;
  appId?: string;
  backendExecutable?: string;
  macosManagedPreferencePaths?: string[];
}): Promise<ManagedPolicy> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? execFileAsync;
  const productName = options.productName ?? 'Headlamp';
  const backendExecutable = options.backendExecutable ?? defaultBackendExecutable();
  let policy: Record<string, any> | undefined;
  let source: PolicySource | undefined;
  let invalidSourcePath: string | undefined;
  let windowsProgramData: string | undefined;

  if (platform === 'win32') {
    const windowsResult = await readWindowsMachinePolicy(run, backendExecutable, productName);
    policy = windowsResult.policy;
    windowsProgramData = windowsResult.programData;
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
        ProgramData: platform === 'win32' ? windowsProgramData : undefined,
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

const HEADLAMP_CONFIG_ENV_PREFIX = 'HEADLAMP_CONFIG_';

function environmentName(key: string): string {
  return `${HEADLAMP_CONFIG_ENV_PREFIX}${key.replaceAll('-', '_').toUpperCase()}`;
}

/**
 * Normalizes a koanf-style HEADLAMP_CONFIG environment key.
 * @param envKey - Environment variable name to inspect.
 * @returns A hyphenated lowercase suffix, or undefined without the prefix.
 */
function normalizedHeadlampConfigEnvKey(envKey: string): string | undefined {
  // Match backend/pkg/config/config.go (koanf env.Provider("HEADLAMP_CONFIG_", ...)):
  // prefix match is case-sensitive uppercase, and only the suffix is lowercased and hyphenated.
  if (!envKey.startsWith(HEADLAMP_CONFIG_ENV_PREFIX)) {
    return undefined;
  }
  return envKey.slice(HEADLAMP_CONFIG_ENV_PREFIX.length).toLowerCase().replaceAll('_', '-');
}

/**
 * Reports whether envKey is a case variant of HEADLAMP_CONFIG_SETTINGS.
 * @param envKey - Environment variable name to inspect.
 * @returns True when the key must not reach the backend environment.
 */
function isHeadlampConfigSettingsEnvKey(envKey: string): boolean {
  return envKey.toUpperCase() === `${HEADLAMP_CONFIG_ENV_PREFIX}SETTINGS`;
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
 * @param policy - Selected managed policy.
 * @param environment - Base backend environment.
 * @param commandLine - Backend command-line arguments already selected by the app.
 * @returns Sanitized environment and source diagnostics for every allowlisted key.
 */
export function applyManagedBackendPolicy(
  policy: ManagedPolicy,
  environment: NodeJS.ProcessEnv,
  commandLine: string[]
): { environment: NodeJS.ProcessEnv; diagnostics: PolicyDiagnostic[] } {
  const result = { ...environment };
  // Desktop admin settings discovery is owned by loadManagedPolicy and passed via --settings.
  // Clear any user-set HEADLAMP_CONFIG_SETTINGS (including case variants normalized by koanf's
  // loadConfigFromEnv or Windows case-insensitive environments) so it cannot inject browser
  // settings when a managed policy has only backend options or no browser settings.
  const existingEnvKeys = new Set<string>();
  for (const envKey of Object.keys(result)) {
    if (isHeadlampConfigSettingsEnvKey(envKey)) {
      delete result[envKey];
      continue;
    }
    const normalized = normalizedHeadlampConfigEnvKey(envKey);
    if (normalized !== undefined && result[envKey] !== undefined) {
      existingEnvKeys.add(normalized);
    }
  }
  const diagnostics: PolicyDiagnostic[] = [];

  for (const [key, expectedType] of Object.entries(BACKEND_POLICY_TYPES)) {
    const envName = environmentName(key);
    let source: PolicyValueSource = 'default';
    if (hasCommandLineValue(commandLine, key, expectedType)) {
      source = 'command-line';
    } else if (existingEnvKeys.has(key)) {
      source = 'environment';
    } else if (typeof policy.backend[key] === expectedType) {
      for (const existingKey of Object.keys(result)) {
        if (existingKey !== envName && existingKey.toUpperCase() === envName) {
          delete result[existingKey];
        }
      }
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

/**
 * Converts parsed Electron command-line values to backend flag syntax.
 * @param commandLine - Existing backend arguments.
 * @param values - Parsed Electron values, which may contain repeated CLI arrays.
 * @returns A copied argument list with the final value for each supported flag.
 */
export function backendPolicyCommandLine(
  commandLine: string[],
  values: BackendPolicyCommandLine
): string[] {
  const result = [...commandLine];
  for (const key of Object.keys(BACKEND_POLICY_TYPES)) {
    const camelCaseKey = key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    const rawValue =
      values[key as keyof BackendPolicyCommandLine] ??
      (values as Record<string, unknown>)[camelCaseKey];
    const value = Array.isArray(rawValue) ? rawValue[rawValue.length - 1] : rawValue;
    if (value !== undefined) {
      result.push(`--${key}=${String(value)}`);
    }
  }
  return result;
}

/**
 * Starts the backend with command-line, environment, and policy precedence applied.
 * @param spawn - Process factory to invoke.
 * @param executable - Backend executable path.
 * @param commandLine - Base backend arguments.
 * @param commandLineValues - Parsed values to append as backend flags.
 * @param policy - Managed policy loaded by the desktop app.
 * @param environment - Base environment inherited by the backend.
 * @returns The spawned process, final arguments, and source diagnostics.
 */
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
