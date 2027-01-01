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

/**
 * plugin-management-utils.js has the core logic for managing plugins in Headlamp.
 *
 * Provides methods for installing, updating, listing and uninstalling plugins.
 *
 * Used by:
 * - plugins/headlamp-plugin/bin/headlamp-plugin.js cli
 * - app/ to manage plugins.
 */
import crypto from 'crypto';
import dns from 'dns';
import envPaths from 'env-paths';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';

let appConfigDirName = 'Headlamp';
let pluginDataPath: string | undefined;
let installationIntegrityEnabled = false;
let extraFileDownloadsEnabled = false;
let localhostDownloadsEnabledForTesting = false;

const MAX_ARCHIVE_REDIRECTS = 10;
const DEFAULT_MAX_ARCHIVE_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVE_EXTRACT_ENTRIES = 10_000;
const DEFAULT_MAX_ARCHIVE_EXTRACT_BYTES = 512 * 1024 * 1024;

/** Resource bounds applied when downloading and extracting plugin archives. */
export interface ArchiveLimits {
  /** Maximum compressed archive or extra-file download size in bytes. */
  maxDownloadBytes: number;
  /** Maximum number of tar archive entries permitted during extraction. */
  maxEntries: number;
  /** Maximum total uncompressed entry size in bytes permitted during extraction. */
  maxExtractedBytes: number;
}

const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxDownloadBytes: DEFAULT_MAX_ARCHIVE_DOWNLOAD_BYTES,
  maxEntries: DEFAULT_MAX_ARCHIVE_EXTRACT_ENTRIES,
  maxExtractedBytes: DEFAULT_MAX_ARCHIVE_EXTRACT_BYTES,
};

let archiveLimits: ArchiveLimits = { ...DEFAULT_ARCHIVE_LIMITS };

/**
 * Overrides archive download and extraction limits in test environments.
 *
 * @param limits - Partial limits to override, or omit to restore defaults.
 */
export function setArchiveLimitsForTesting(limits?: Partial<ArchiveLimits>): void {
  if (process.env.NODE_ENV !== 'test' || !limits) {
    archiveLimits = { ...DEFAULT_ARCHIVE_LIMITS };
    return;
  }
  archiveLimits = {
    maxDownloadBytes: limits.maxDownloadBytes ?? DEFAULT_ARCHIVE_LIMITS.maxDownloadBytes,
    maxEntries: limits.maxEntries ?? DEFAULT_ARCHIVE_LIMITS.maxEntries,
    maxExtractedBytes: limits.maxExtractedBytes ?? DEFAULT_ARCHIVE_LIMITS.maxExtractedBytes,
  };
}

/**
 * Sets the application name used for per-user storage directories.
 *
 * @param name - Runtime product name for the desktop application.
 */
export function setAppConfigDirName(name: string): void {
  appConfigDirName = name;
}

/**
 * Sets the application-owned state directory used by desktop installations.
 *
 * @param directory - Absolute directory for receipts and prepared files.
 */
export function setPluginDataPath(directory: string): void {
  pluginDataPath = directory;
  PREPARED_PLUGIN_EXECUTABLES_PATH = preparedPluginExecutablesPath();
  PREPARED_PLUGIN_SCRIPTS_PATH = preparedPluginScriptsPath();
  PLUGIN_INSTALLATION_RECEIPTS_PATH = pluginInstallationReceiptsPath();
}

/**
 * Controls whether Artifact Hub provenance receipts are recorded during installation.
 *
 * @param enabled - Whether installation provenance is required and recorded.
 */
export function setInstallationIntegrityEnabled(enabled: boolean): void {
  installationIntegrityEnabled = enabled;
}

/**
 * Controls whether platform-specific plugin executables are downloaded.
 *
 * @param enabled - Whether matching platform extra files should be installed.
 */
export function setExtraFileDownloadsEnabled(enabled: boolean): void {
  extraFileDownloadsEnabled = enabled;
}

export function setLocalhostDownloadsEnabledForTesting(enabled: boolean): void {
  localhostDownloadsEnabledForTesting = process.env.NODE_ENV === 'test' && enabled;
}

/**
 * Returns the base directory for application-managed user data.
 *
 * @returns The data directory when it exists, otherwise the config directory.
 */
function defaultAppDataDir(): string {
  const paths = envPaths(appConfigDirName, { suffix: '' });
  return fs.existsSync(paths.data) ? paths.data : paths.config;
}

// comment out for testing
// function sleep(ms) {
//   // console.log(ms)
//   // return new Promise(function (resolve) {
//   //   setTimeout(resolve, ms+2000);
//   // });
// }

/**
 * TLS certificate error codes that indicate a certificate verification failure.
 */
const TLS_ERROR_CODES = [
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
];

/**
 * Extracts TLS error code from an error object.
 * Checks both err.code directly and err.cause.code for TLS error codes.
 *
 * @param err - The error object to extract the code from
 * @param tlsErrorCodes - Array of TLS error codes to match against
 * @returns The TLS error code if found, undefined otherwise
 */
function extractTlsErrorCode(err: unknown, tlsErrorCodes: string[]): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const directCode = 'code' in err ? (err as { code?: string }).code : undefined;
  const causeCode =
    err.cause && typeof err.cause === 'object' && 'code' in err.cause
      ? (err.cause as { code: string }).code
      : undefined;
  const code = directCode ?? causeCode;
  return code && tlsErrorCodes.includes(code) ? code : undefined;
}

/**
 * Fetches a resource with bounded retries for transient HTTP and network failures.
 *
 * Aborted requests are not retried. Successful and permanent-error responses are
 * returned to the caller for normal response handling.
 *
 * @param url - Resource URL to fetch.
 * @param options - Fetch options, including an optional abort signal.
 * @param maxRetries - Maximum retries after the initial attempt.
 * @returns The final response, or the first non-transient failure response.
 * @throws When retries are exhausted or the request is aborted.
 */
async function retryRequest(
  performAttempt: () => Promise<Response>,
  signal?: AbortSignal | null,
  maxRetries = 3
): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await performAttempt();
      const transient =
        response.status === 408 || response.status === 429 || response.status >= 500;
      if (response.ok || !transient || attempt === maxRetries) return response;
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (attempt === maxRetries) throw error;
    }

    await new Promise<void>((resolve, reject) => {
      const rejectAbort = () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal?.aborted) {
        rejectAbort();
        return;
      }
      const abortHandler = () => {
        clearTimeout(timeout);
        rejectAbort();
      };
      const timeout = setTimeout(() => {
        signal?.removeEventListener('abort', abortHandler);
        resolve();
      }, Math.pow(2, attempt) * 1000);
      signal?.addEventListener('abort', abortHandler, { once: true });
    });
  }
  throw new Error('Retry limit exhausted');
}

export async function fetchWithRetry(
  url: string,
  options: RequestInit & { follow?: number } = {},
  maxRetries = 3
): Promise<Response> {
  return retryRequest(() => fetch(url, options), options.signal, maxRetries);
}

/**
 * `ProgressResp` is an interface for progress response.
 *
 * @interface
 * @property {string} type - The type of the progress response.
 * @property {string} message - The message of the progress response.
 * @property {Record<string, any>} data - Additional data for the progress response. Optional.
 */
/** Progress event emitted by plugin lifecycle operations. */
export interface ProgressResp {
  /** Event category. */
  type: string;
  /** Human-readable status text. */
  message: string;
  /** Optional operation-specific data. */
  data?: Record<string, any>;
}

/** Receives status updates from plugin lifecycle operations. */
export type ProgressCallback = (progress: ProgressResp) => void;

/** Installed plugin metadata returned by {@link PluginManager.list}. */
export interface PluginData {
  /** Package name, falling back to the inventory folder name. */
  pluginName: string;
  /** Display title from Artifact Hub metadata. */
  pluginTitle: string;
  /** Installed package version. */
  pluginVersion: string;
  /** Bundle directory name within the plugin inventory. */
  folderName: string;
  /** Artifact Hub package URL recorded at installation time. */
  artifacthubURL: string;
  /** Artifact Hub repository name. */
  repoName: string;
  /** Artifact Hub publisher name. */
  author: string;
  /** Artifact Hub version recorded at installation time. */
  artifacthubVersion: string;
}

/**
 * ExtraFile is a type for extra files that can be downloaded and extracted.
 */
export type ExtraFile = {
  /** URL of the file to download. */
  url: string;
  /** Checksum of the file in the format "sha256:checksum". */
  checksum: string;
  /**
   * Architecture of the file in the format "os/arch".
   * @example
   * 'win32/x64' 'darwin/arm64' 'darwin/x64' 'linux/arm64' 'linux/x64
   */
  arch: string;
  /**
   * Output files to be extracted.
   * The key is the output path and the value is the input path in the archive.
   * @example
   * output: {
   *   minikube": {
   *     output: 'minikube',
   *     input: 'out/minikube-linux-arm64'
   *   }
   * }
   */
  output: {
    [key: string]: {
      /** The output file path. */
      output: string;
      /** The input file path. */
      input: string;
    };
  };
};
/** Validated subset of Artifact Hub package metadata used by the installer. */
export interface ArtifactHubHeadlampPkg {
  /** Immutable Artifact Hub package identifier. */
  packageId: string;
  /** Package slug used as the plugin name. */
  name: string;
  /** Human-readable package title. */
  display_name: string;
  /** Artifact Hub repository containing the package. */
  repository: {
    /** Immutable Artifact Hub repository identifier. */
    repositoryId: string;
    /** Repository name. */
    name: string;
    /** Publisher alias. */
    user_alias: string;
  };
  /** Package version. */
  version: string;
  /** HTTPS URL of the plugin archive. */
  archiveURL: string;
  /** SHA-256 digest of the archive bytes. */
  archiveChecksum: string;
  /** Distribution compatibility selector. */
  distroCompat: string;
  /** SemVer range of compatible Headlamp versions. */
  versionCompat: string;
  /**
   * Optional extra files to download.
   * @see ExtraFile
   */
  extraFiles?: Record<string, ExtraFile>;
}

/** Artifact Hub provenance expected for a managed plugin installation. */
export interface ArtifactHubPluginIdentity {
  /** Artifact Hub repository name recorded by the installer. */
  repository: string;
  /** Artifact Hub package name within the repository. */
  package: string;
  /** Immutable Artifact Hub package identifier, when the policy requires one. */
  packageId?: string;
  /** Immutable Artifact Hub repository identifier, when the policy requires one. */
  repositoryId?: string;
}

/** App-owned provenance and digest state for one installed plugin bundle. */
export interface PluginInstallationReceipt extends Required<ArtifactHubPluginIdentity> {
  /** Canonical parent directory containing the plugin inventory. */
  inventoryPath: string;
  /** Bundle directory name within the inventory. */
  bundleName: string;
  /** Relative file paths and their lowercase SHA-256 digests. */
  files: Record<string, string>;
}

interface PluginInstallationReceiptStore {
  version: 1;
  receipts: PluginInstallationReceipt[];
}

/**
 * Package-local consistency metadata for a managed plugin.
 *
 * Headlamp records this after checksum-verifying and installing an Artifact Hub archive. It detects
 * accidental corruption and changes that leave the recorded digests untouched. Because the plugin
 * bundle contains both the files and this metadata, it does not authenticate publisher identity or
 * resist an actor who can replace or pre-position the whole bundle and recompute the metadata.
 */
interface PluginPackageIntegrity {
  version: 1;
  executables?: Record<string, string>;
}

function getPluginDataPath(): string {
  return pluginDataPath || defaultAppDataDir();
}

/** Current app-owned root for one-time executable copies. */
export let PREPARED_PLUGIN_EXECUTABLES_PATH = preparedPluginExecutablesPath();
/** Current app-owned root for one-time script copies. */
export let PREPARED_PLUGIN_SCRIPTS_PATH = preparedPluginScriptsPath();
/** Current app-owned installation receipt file. */
export let PLUGIN_INSTALLATION_RECEIPTS_PATH = pluginInstallationReceiptsPath();

/** Returns the app-owned root for one-time plugin script copies. */
export function preparedPluginScriptsPath(): string {
  return path.join(getPluginDataPath(), 'prepared-plugin-scripts');
}

/** Returns the app-owned file containing installation receipts. */
export function pluginInstallationReceiptsPath(): string {
  return path.join(getPluginDataPath(), 'plugin-installation-receipts.json');
}

/** Returns the app-owned root for one-time plugin executable copies. */
export function preparedPluginExecutablesPath(): string {
  return path.join(getPluginDataPath(), 'prepared-plugin-executables');
}

/**
 * Computes the SHA-256 digest of a plugin file.
 *
 * @param file - File to hash.
 * @returns The lowercase hexadecimal digest.
 */
function hashPluginFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Computes the stable digest of package.json without its self-referential integrity metadata.
 *
 * Excluding `headlampPluginIntegrity` allows receipts to be updated without invalidating the
 * package digest. Consequently, this digest is a consistency check, not authentication of the
 * package-local receipt.
 *
 * @param packageJson - Parsed plugin package.json.
 * @returns The lowercase hexadecimal SHA-256 digest.
 */
function hashPluginPackage(packageJson: Record<string, unknown>): string {
  const contents = { ...packageJson };
  delete contents.headlampPluginIntegrity;
  return crypto.createHash('sha256').update(JSON.stringify(contents)).digest('hex');
}

/**
 * Builds a deterministic map of relative plugin file paths to SHA-256 digests.
 *
 * @param bundlePath - Canonical plugin bundle directory.
 * @returns Digests for every regular file in the bundle.
 * @throws When the bundle contains a symbolic link or non-file entry.
 */
async function pluginBundleFiles(bundlePath: string): Promise<Record<string, string>> {
  const files: Record<string, string> = Object.create(null);

  /** Visits one bundle directory and adds its regular files to the digest map. */
  async function visit(directory: string): Promise<void> {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const entryPath = path.join(directory, entry.name);
      const stat = fs.lstatSync(entryPath);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        throw new Error(`Unsupported plugin file: ${entry.name}`);
      }
      if (stat.isDirectory()) {
        await visit(entryPath);
      } else {
        const relativePath = path.relative(bundlePath, entryPath).split(path.sep).join('/');
        files[relativePath] =
          relativePath === 'package.json'
            ? hashPluginPackage(JSON.parse(await fs.promises.readFile(entryPath, 'utf8')))
            : await hashPluginFile(entryPath);
      }
    }
  }
  await visit(bundlePath);
  return files;
}

/**
 * Reads and structurally validates package-local plugin integrity metadata.
 *
 * This validates metadata shape only; it does not authenticate who wrote the metadata.
 *
 * @param bundlePath - Plugin bundle containing package.json.
 * @returns Valid integrity metadata, or undefined when missing or malformed.
 */
function readPluginIntegrity(bundlePath: string): PluginPackageIntegrity | undefined {
  try {
    const bundle = fs.realpathSync(bundlePath);
    const packagePath = path.join(bundle, 'package.json');
    if (fs.lstatSync(packagePath).isSymbolicLink()) return undefined;
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    const integrity = packageJson.headlampPluginIntegrity as PluginPackageIntegrity | undefined;
    const validFiles = (files: Record<string, string> | undefined) =>
      files &&
      Object.entries(files).every(([file, digest]) => file !== '' && /^[a-f0-9]{64}$/.test(digest));
    if (integrity?.version !== 1) return undefined;
    if (integrity.executables && !validFiles(integrity.executables)) {
      return undefined;
    }
    return integrity;
  } catch {
    return undefined;
  }
}

/**
 * Atomically updates a plugin's package.json after rejecting a symbolic-link package file.
 *
 * @param bundlePath - Plugin bundle containing package.json.
 * @param update - Mutation to apply to the parsed package object.
 */
function updatePluginPackage(
  bundlePath: string,
  update: (packageJson: Record<string, unknown>) => void
): void {
  const bundle = fs.realpathSync(bundlePath);
  const packagePath = path.join(bundle, 'package.json');
  const packageStats = fs.lstatSync(packagePath);
  if (packageStats.isSymbolicLink()) {
    throw new Error('Invalid plugin package.json');
  }
  const packageMode = packageStats.mode & 0o777;
  const packageJson: Record<string, unknown> = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
  update(packageJson);
  const temporaryFile = `${packagePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, `${JSON.stringify(packageJson, null, 2)}\n`, {
      mode: packageMode,
    });
    renameWithRetry(temporaryFile, packagePath);
  } finally {
    fs.rmSync(temporaryFile, { force: true });
  }
}

function renameWithRetry(source: string, target: string): void {
  let attempts = 0;
  while (true) {
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      if ((code !== 'EPERM' && code !== 'EACCES') || attempts >= 20) throw error;
      attempts++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

/**
 * Merges package-local integrity metadata without discarding another receipt category.
 *
 * @param bundlePath - Plugin bundle containing package.json.
 * @param update - Installation or executable integrity fields to merge.
 */
function writePluginIntegrity(
  bundlePath: string,
  update: Partial<Omit<PluginPackageIntegrity, 'version'>>
): void {
  updatePluginPackage(bundlePath, packageJson => {
    packageJson.headlampPluginIntegrity = {
      ...readPluginIntegrity(bundlePath),
      ...update,
      version: 1,
    };
  });
}

/** Reads structurally valid installation receipts from app-owned state. */
function isPluginInstallationReceipt(value: unknown): value is PluginInstallationReceipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as PluginInstallationReceipt;
  const validFiles =
    receipt.files &&
    typeof receipt.files === 'object' &&
    !Array.isArray(receipt.files) &&
    Object.entries(receipt.files).every(
      ([file, digest]) => file !== '' && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)
    );
  return (
    typeof receipt.inventoryPath === 'string' &&
    path.isAbsolute(receipt.inventoryPath) &&
    typeof receipt.bundleName === 'string' &&
    receipt.bundleName !== '' &&
    typeof receipt.repository === 'string' &&
    typeof receipt.package === 'string' &&
    typeof receipt.packageId === 'string' &&
    typeof receipt.repositoryId === 'string' &&
    Boolean(validFiles)
  );
}

function readPluginInstallationReceipts(receiptFile: string): PluginInstallationReceipt[] {
  try {
    const store = JSON.parse(
      fs.readFileSync(receiptFile, 'utf8')
    ) as PluginInstallationReceiptStore;
    if (store.version !== 1 || !Array.isArray(store.receipts)) return [];
    return store.receipts.filter(isPluginInstallationReceipt);
  } catch {
    return [];
  }
}

/** Atomically replaces app-owned installation receipt state. */
function writePluginInstallationReceipts(
  receiptFile: string,
  receipts: PluginInstallationReceipt[]
): void {
  fs.mkdirSync(path.dirname(receiptFile), { recursive: true, mode: 0o700 });
  const temporaryFile = `${receiptFile}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, `${JSON.stringify({ version: 1, receipts }, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    fs.renameSync(temporaryFile, receiptFile);
  } finally {
    fs.rmSync(temporaryFile, { force: true });
  }
}

/**
 * Reads the app-owned installation receipt for one canonical bundle and Artifact Hub identity.
 *
 * The canonical inventory path and bundle directory are part of the authenticated lookup key, so
 * a receipt for one installed location cannot authorize a bundle copied or pre-positioned elsewhere.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param identity - Artifact Hub identity expected by the caller.
 * @param receiptFile - App-owned receipt store.
 * @returns The matching receipt, or undefined when it is absent, malformed, or has different IDs.
 */
export function readPluginInstallationReceipt(
  bundlePath: string,
  identity: ArtifactHubPluginIdentity,
  receiptFile = pluginInstallationReceiptsPath()
): PluginInstallationReceipt | undefined {
  const canonicalBundle = fs.realpathSync(bundlePath);
  const inventoryPath = path.dirname(canonicalBundle);
  const bundleName = path.basename(canonicalBundle);
  const receipt = readPluginInstallationReceipts(receiptFile).find(
    candidate => candidate.inventoryPath === inventoryPath && candidate.bundleName === bundleName
  );
  if (
    !receipt ||
    receipt.repository !== identity.repository ||
    receipt.package !== identity.package ||
    (identity.packageId !== undefined && receipt.packageId !== identity.packageId) ||
    (identity.repositoryId !== undefined && receipt.repositoryId !== identity.repositoryId)
  ) {
    return undefined;
  }
  return receipt;
}

/**
 * Records the current managed bundle contents and installer-supplied Artifact Hub identity.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param identity - Artifact Hub identity obtained by the installation flow.
 * @param receiptFile - App-owned receipt store.
 * @throws When either identity field is not a UUID.
 */
export async function recordPluginInstallationIntegrity(
  bundlePath: string,
  identity: Required<ArtifactHubPluginIdentity>,
  receiptFile = pluginInstallationReceiptsPath()
): Promise<void> {
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  const name = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  if (
    !name.test(identity.repository) ||
    !name.test(identity.package) ||
    !uuid.test(identity.packageId) ||
    !uuid.test(identity.repositoryId)
  ) {
    throw new Error('Invalid Artifact Hub plugin identity');
  }
  const canonicalBundle = fs.realpathSync(bundlePath);
  const receipt: PluginInstallationReceipt = {
    ...identity,
    inventoryPath: path.dirname(canonicalBundle),
    bundleName: path.basename(canonicalBundle),
    files: await pluginBundleFiles(canonicalBundle),
  };
  const releaseReceiptLock = await acquireDiskPluginLifecycleLock(receiptFile, null);
  try {
    const receipts = readPluginInstallationReceipts(receiptFile).filter(
      candidate =>
        candidate.inventoryPath !== receipt.inventoryPath ||
        candidate.bundleName !== receipt.bundleName
    );
    writePluginInstallationReceipts(receiptFile, [...receipts, receipt]);
  } finally {
    releaseReceiptLock();
  }
}

/**
 * Checks a managed bundle against its app-owned receipt and expected Artifact Hub identity.
 *
 * Provenance decisions must never use package-local metadata: a pre-positioned bundle can rewrite
 * both its files and `package.json`. The receipt used here is created only by Headlamp's verified
 * install flow and stored outside plugin-controlled inventory, bound to its canonical location.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param identity - Artifact Hub identity expected by the caller.
 * @param receiptFile - App-owned receipt store.
 * @returns Whether the receipt identity and all recorded file digests match.
 */
export async function verifyPluginInstallationIntegrity(
  bundlePath: string,
  identity: ArtifactHubPluginIdentity,
  receiptFile = pluginInstallationReceiptsPath()
): Promise<boolean> {
  try {
    const canonicalBundle = fs.realpathSync(bundlePath);
    const receipt = readPluginInstallationReceipt(canonicalBundle, identity, receiptFile);
    if (!receipt) return false;
    const currentFiles = await pluginBundleFiles(canonicalBundle);
    const recordedPaths = Object.keys(receipt.files);
    return (
      Object.keys(currentFiles).length === recordedPaths.length &&
      recordedPaths.every(file => currentFiles[file] === receipt.files[file])
    );
  } catch {
    return false;
  }
}

const RECEIPT_STORE_FILENAME = 'plugin-installation-receipts.json';
const RECEIPT_LOCK_SYNC_WAIT_MS = 10;
const RECEIPT_LOCK_SYNC_MAX_WAITS = 500;
const RECEIPT_LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const relative = path.relative(directoryPath, candidatePath);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

function withReceiptStoreLockSync<T>(receiptFile: string, fn: () => T): T {
  const createdDirs: string[] = [];
  let consecutiveEnoent = 0;
  let release: (() => void) | undefined;
  try {
    for (let waited = 0; waited < RECEIPT_LOCK_SYNC_MAX_WAITS; waited++) {
      const attempt = tryAcquireDiskLockOnce(receiptFile, createdDirs);
      if (attempt.status === 'acquired') {
        release = attempt.release;
        return fn();
      }
      if (attempt.status === 'retry' && attempt.error) {
        if (++consecutiveEnoent >= MAX_DISK_LOCK_RETRIES) throw attempt.error;
      }
      Atomics.wait(RECEIPT_LOCK_SLEEP_BUFFER, 0, 0, RECEIPT_LOCK_SYNC_WAIT_MS);
    }
    throw new Error('Plugin receipt store is busy');
  } finally {
    if (release) release();
    else cleanupLockRoot(diskLifecycleLockPaths(receiptFile).root, createdDirs);
  }
}

/** Removes app-owned provenance for an uninstalled bundle. */
function removePluginInstallationReceipt(bundlePath: string, receiptFile: string): void {
  if (!fs.existsSync(receiptFile)) return;
  const { inventoryPath, bundleName } = pluginInstallationReceiptKey(bundlePath);
  withReceiptStoreLockSync(receiptFile, () => {
    const receipts = readPluginInstallationReceipts(receiptFile);
    const retained = receipts.filter(
      receipt => receipt.inventoryPath !== inventoryPath || receipt.bundleName !== bundleName
    );
    if (retained.length !== receipts.length) {
      writePluginInstallationReceipts(receiptFile, retained);
    }
  });
}

function pluginInstallationReceiptKey(bundlePath: string): {
  inventoryPath: string;
  bundleName: string;
} {
  const resolvedBundle = path.resolve(bundlePath);
  const canonicalBundle = fs.existsSync(resolvedBundle)
    ? fs.realpathSync(resolvedBundle)
    : path.join(fs.realpathSync(path.dirname(resolvedBundle)), path.basename(resolvedBundle));
  return {
    inventoryPath: path.dirname(canonicalBundle),
    bundleName: path.basename(canonicalBundle),
  };
}

function pluginInstallationReceiptForBundle(
  bundlePath: string,
  receiptFile: string
): PluginInstallationReceipt | undefined {
  const key = pluginInstallationReceiptKey(bundlePath);
  return readPluginInstallationReceipts(receiptFile).find(
    receipt => receipt.inventoryPath === key.inventoryPath && receipt.bundleName === key.bundleName
  );
}

function resolveReceiptStoreForMarker(
  bundlePath: string,
  markerPath: string,
  fallbackReceiptFile: string
): string {
  let rawMarker: unknown;
  try {
    rawMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    return fallbackReceiptFile;
  }
  if (!rawMarker || typeof rawMarker !== 'object' || !('receiptFile' in rawMarker)) {
    return fallbackReceiptFile;
  }
  const markerReceiptFile = (rawMarker as { receiptFile?: unknown }).receiptFile;
  if (
    typeof markerReceiptFile !== 'string' ||
    !path.isAbsolute(markerReceiptFile) ||
    path.normalize(markerReceiptFile) !== markerReceiptFile ||
    path.basename(markerReceiptFile) !== RECEIPT_STORE_FILENAME
  ) {
    throw new Error('Invalid plugin installation receipt snapshot marker');
  }
  const key = pluginInstallationReceiptKey(bundlePath);
  const canonicalInventory = fs.realpathSync.native(key.inventoryPath);
  const receiptDir = path.dirname(markerReceiptFile);
  const canonicalReceiptDir = fs.existsSync(receiptDir)
    ? fs.realpathSync.native(receiptDir)
    : receiptDir;
  if (isPathInsideDirectory(canonicalReceiptDir, canonicalInventory)) {
    throw new Error('Invalid plugin installation receipt snapshot marker');
  }
  if (fs.existsSync(markerReceiptFile) && fs.lstatSync(markerReceiptFile).isSymbolicLink()) {
    throw new Error('Invalid plugin installation receipt snapshot marker');
  }
  return path.join(canonicalReceiptDir, RECEIPT_STORE_FILENAME);
}

function savePluginInstallationReceiptSnapshot(
  bundlePath: string,
  snapshotPath: string,
  receiptFile = pluginInstallationReceiptsPath()
): boolean {
  const receipt = fs.existsSync(receiptFile)
    ? withReceiptStoreLockSync(
        receiptFile,
        () => pluginInstallationReceiptForBundle(bundlePath, receiptFile) ?? null
      )
    : null;
  if (!installationIntegrityEnabled && receipt === null) return false;
  const appSnapshotPath = appPluginInstallationReceiptSnapshotPath(
    bundlePath,
    snapshotPath,
    receiptFile
  );
  // Inventory staging only records the random token and originating store path; receipt bytes
  // remain in app-owned state.
  fs.mkdirSync(path.dirname(appSnapshotPath), { recursive: true, mode: 0o700 });
  const canonicalReceiptFile = path.join(
    fs.realpathSync.native(path.dirname(path.resolve(receiptFile))),
    path.basename(receiptFile)
  );
  fs.writeFileSync(appSnapshotPath, `${JSON.stringify(receipt)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  try {
    fs.writeFileSync(
      snapshotPath,
      `${JSON.stringify({ version: 1, receiptFile: canonicalReceiptFile })}\n`,
      {
        flag: 'wx',
        mode: 0o600,
      }
    );
  } catch (error) {
    fs.rmSync(appSnapshotPath, { force: true });
    throw error;
  }
  return true;
}

function restorePluginInstallationReceiptSnapshot(
  bundlePath: string,
  snapshotPath: string,
  receiptFile = pluginInstallationReceiptsPath()
): void {
  const key = pluginInstallationReceiptKey(bundlePath);
  const targetReceiptFile = resolveReceiptStoreForMarker(bundlePath, snapshotPath, receiptFile);
  const appSnapshotPath = appPluginInstallationReceiptSnapshotPath(
    bundlePath,
    snapshotPath,
    targetReceiptFile
  );
  if (fs.lstatSync(appSnapshotPath).isSymbolicLink()) {
    throw new Error('Invalid plugin installation receipt snapshot');
  }
  const saved: unknown = JSON.parse(fs.readFileSync(appSnapshotPath, 'utf8'));
  if (
    saved !== null &&
    (!isPluginInstallationReceipt(saved) ||
      saved.inventoryPath !== key.inventoryPath ||
      saved.bundleName !== key.bundleName)
  ) {
    throw new Error('Invalid plugin installation receipt snapshot');
  }
  withReceiptStoreLockSync(targetReceiptFile, () => {
    const current = pluginInstallationReceiptForBundle(bundlePath, targetReceiptFile) ?? null;
    if (JSON.stringify(current) === JSON.stringify(saved)) return;
    const retained = readPluginInstallationReceipts(targetReceiptFile).filter(
      receipt =>
        receipt.inventoryPath !== key.inventoryPath || receipt.bundleName !== key.bundleName
    );
    writePluginInstallationReceipts(
      targetReceiptFile,
      saved === null ? retained : [...retained, saved]
    );
  });
}

function appPluginInstallationReceiptSnapshotPath(
  bundlePath: string,
  markerPath: string,
  receiptFile: string
): string {
  const entry = parseStagedPluginEntry(path.basename(markerPath));
  const key = pluginInstallationReceiptKey(bundlePath);
  if (!entry || entry.kind !== 'receipt' || entry.bundleName !== key.bundleName) {
    throw new Error('Invalid plugin installation receipt snapshot marker');
  }
  const token = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        inventoryPath: key.inventoryPath,
        bundleName: key.bundleName,
        operation: entry.operation,
        token: entry.token,
      })
    )
    .digest('hex');
  return `${receiptFile}.${token}.snapshot`;
}

function removePluginInstallationReceiptSnapshot(
  bundlePath: string,
  markerPath: string,
  receiptFile = pluginInstallationReceiptsPath()
): string {
  const targetReceiptFile = resolveReceiptStoreForMarker(bundlePath, markerPath, receiptFile);
  const appSnapshotPath = appPluginInstallationReceiptSnapshotPath(
    bundlePath,
    markerPath,
    targetReceiptFile
  );
  if (fs.existsSync(appSnapshotPath) && !fs.lstatSync(appSnapshotPath).isSymbolicLink()) {
    fs.rmSync(appSnapshotPath, { force: true });
  }
  fs.rmSync(markerPath, { force: true });
  return targetReceiptFile;
}

/**
 * Copies a receipted plugin script into a private directory and verifies the copied bytes.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param scriptPath - Bundle-relative script path.
 * @param identity - Artifact Hub identity expected by the caller.
 * @param preparedRoot - App-managed root for one-time script copies.
 * @returns The prepared script path, or a non-sensitive failure reason.
 */
export async function preparePluginScript(
  bundlePath: string,
  scriptPath: string,
  identity: ArtifactHubPluginIdentity,
  preparedRoot = preparedPluginScriptsPath(),
  receiptFile = pluginInstallationReceiptsPath()
): Promise<{ ok: true; scriptPath: string } | { ok: false; reason: string }> {
  let preparedDirectory: string | undefined;
  try {
    const canonicalBundle = fs.realpathSync(bundlePath);
    const requestedScript = path.resolve(canonicalBundle, scriptPath);
    const canonicalScript = fs.realpathSync(requestedScript);
    const relativeScript = path.relative(canonicalBundle, canonicalScript);
    if (
      relativeScript === '' ||
      relativeScript === '..' ||
      relativeScript.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeScript) ||
      fs.lstatSync(requestedScript).isSymbolicLink()
    ) {
      return { ok: false, reason: 'unavailable-file' };
    }
    const receipt = readPluginInstallationReceipt(canonicalBundle, identity, receiptFile);
    const digest = receipt?.files[relativeScript.split(path.sep).join('/')];
    if (!digest) return { ok: false, reason: 'missing-receipt' };

    fs.mkdirSync(preparedRoot, { recursive: true, mode: 0o700 });
    preparedDirectory = fs.mkdtempSync(path.join(preparedRoot, 'run-'));
    const preparedScript = path.join(preparedDirectory, path.basename(canonicalScript));
    fs.copyFileSync(canonicalScript, preparedScript, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(preparedScript, 0o400);
    if (digest !== (await hashPluginFile(preparedScript))) {
      fs.rmSync(preparedDirectory, { recursive: true, force: true });
      return { ok: false, reason: 'digest-mismatch' };
    }
    return { ok: true, scriptPath: preparedScript };
  } catch {
    if (preparedDirectory) fs.rmSync(preparedDirectory, { recursive: true, force: true });
    return { ok: false, reason: 'unavailable-file' };
  }
}

/**
 * Removes a prepared script directory after validating that it belongs to the prepared root.
 *
 * @param scriptPath - Prepared script to remove.
 * @param preparedRoot - App-managed root for one-time script copies.
 * @throws When the script is not an immediate child of a prepared directory.
 */
export function removePreparedPluginScript(
  scriptPath: string,
  preparedRoot = preparedPluginScriptsPath()
): void {
  const preparedDirectory = path.dirname(path.resolve(scriptPath));
  if (path.dirname(preparedDirectory) !== path.resolve(preparedRoot)) {
    throw new Error('Invalid prepared plugin script path');
  }
  fs.rmSync(preparedDirectory, { recursive: true, force: true });
}

/**
 * Resolves a bundle-relative executable without allowing links or bundle escapes.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param executablePath - Platform-independent bundle-relative executable path.
 * @returns Canonical bundle and executable paths plus the receipt key.
 * @throws When the executable is unavailable, linked, or outside the bundle.
 */
function pluginExecutable(bundlePath: string, executablePath: string) {
  const bundle = fs.realpathSync(bundlePath);
  const requested = path.resolve(bundle, executablePath);
  const platformPath =
    process.platform === 'win32' && !fs.existsSync(requested) ? `${requested}.exe` : requested;
  const executable = fs.realpathSync(platformPath);
  const relative = path.relative(bundle, executable);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    fs.lstatSync(platformPath).isSymbolicLink()
  ) {
    throw new Error(`Invalid plugin executable path: ${executablePath}`);
  }
  return {
    bundle,
    executable,
    logicalPath: executablePath.split(path.sep).join('/'),
  };
}

/**
 * Records package-local digests for executables installed by the verified download flow.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param executablePaths - Platform-independent bundle-relative executable paths.
 */
export async function recordPluginExecutableIntegrity(
  bundlePath: string,
  executablePaths: string[]
): Promise<void> {
  const files: Record<string, string> = {};
  let bundle = fs.realpathSync(bundlePath);
  for (const executablePath of executablePaths) {
    const resolved = pluginExecutable(bundle, executablePath);
    bundle = resolved.bundle;
    files[resolved.logicalPath] = await hashPluginFile(resolved.executable);
  }
  writePluginIntegrity(bundle, { executables: files });
}

/**
 * Verifies that an executable resolves to the expected bundle file and matches its recorded digest.
 *
 * The package-local digest detects replacement that leaves the receipt unchanged; it is not proof of
 * provenance when an actor can rewrite both the executable and its receipt.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param executablePath - Platform-independent bundle-relative executable path.
 * @param absoluteExecutablePath - Absolute path selected for execution.
 * @returns Success or a non-sensitive failure reason.
 */
export async function verifyPluginExecutableIntegrity(
  bundlePath: string,
  executablePath: string,
  absoluteExecutablePath: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const resolved = pluginExecutable(bundlePath, executablePath);
    if (resolved.executable !== fs.realpathSync(absoluteExecutablePath)) {
      return { ok: false, reason: 'unavailable-executable' };
    }
    const digest = readPluginIntegrity(resolved.bundle)?.executables?.[resolved.logicalPath];
    if (!digest) return { ok: false, reason: 'missing-receipt' };
    return digest === (await hashPluginFile(resolved.executable))
      ? { ok: true }
      : { ok: false, reason: 'digest-mismatch' };
  } catch {
    return { ok: false, reason: 'unavailable-executable' };
  }
}

/**
 * Copies a receipted executable into a private directory and verifies the copied bytes.
 *
 * @param bundlePath - Installed plugin bundle.
 * @param executablePath - Platform-independent bundle-relative executable path.
 * @param absoluteExecutablePath - Absolute path selected for execution.
 * @param preparedRoot - App-managed root for one-time executable copies.
 * @param identity - Artifact Hub identity required for a managed user-plugin receipt.
 * @param receiptFile - App-owned installation receipt store.
 * @returns The prepared executable path, or a non-sensitive failure reason.
 */
export async function preparePluginExecutable(
  bundlePath: string,
  executablePath: string,
  absoluteExecutablePath: string,
  preparedRoot = preparedPluginExecutablesPath(),
  identity?: ArtifactHubPluginIdentity,
  receiptFile = pluginInstallationReceiptsPath()
): Promise<{ ok: true; executablePath: string } | { ok: false; reason: string }> {
  let preparedDirectory: string | undefined;
  try {
    const resolved = pluginExecutable(bundlePath, executablePath);
    if (resolved.executable !== fs.realpathSync(absoluteExecutablePath)) {
      return { ok: false, reason: 'unavailable-executable' };
    }
    const digest = identity
      ? readPluginInstallationReceipt(resolved.bundle, identity, receiptFile)?.files[
          resolved.logicalPath
        ]
      : readPluginIntegrity(resolved.bundle)?.executables?.[resolved.logicalPath];
    if (!digest) return { ok: false, reason: 'missing-receipt' };
    fs.mkdirSync(preparedRoot, { recursive: true, mode: 0o700 });
    preparedDirectory = fs.mkdtempSync(path.join(preparedRoot, 'run-'));
    const preparedExecutable = path.join(preparedDirectory, path.basename(resolved.executable));
    fs.copyFileSync(resolved.executable, preparedExecutable, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(preparedExecutable, 0o500);
    if (digest !== (await hashPluginFile(preparedExecutable))) {
      fs.rmSync(preparedDirectory, { recursive: true, force: true });
      return { ok: false, reason: 'digest-mismatch' };
    }
    return { ok: true, executablePath: preparedExecutable };
  } catch {
    if (preparedDirectory) fs.rmSync(preparedDirectory, { recursive: true, force: true });
    return { ok: false, reason: 'unavailable-executable' };
  }
}

/**
 * Removes a prepared executable directory after validating that it belongs to the prepared root.
 *
 * @param executablePath - Prepared executable to remove.
 * @param preparedRoot - App-managed root for one-time executable copies.
 * @throws When the executable is not an immediate child of a prepared directory.
 */
export function removePreparedPluginExecutable(
  executablePath: string,
  preparedRoot = preparedPluginExecutablesPath()
): void {
  const preparedDirectory = path.dirname(path.resolve(executablePath));
  if (path.dirname(preparedDirectory) !== path.resolve(preparedRoot)) {
    throw new Error('Invalid prepared plugin executable path');
  }
  fs.rmSync(preparedDirectory, { recursive: true, force: true });
}

const IGNORABLE_RMDIR_CODES = new Set<unknown>(['ENOENT', 'ENOTEMPTY', 'EEXIST']);

function removeStagingRootIfEmpty(stagingRoot: string): void {
  try {
    fs.rmdirSync(stagingRoot);
  } catch (error) {
    if (!IGNORABLE_RMDIR_CODES.has(errorCode(error))) {
      throw error;
    }
  }
}

function hasCorePluginFiles(bundlePath: string): boolean {
  try {
    return (
      fs.existsSync(path.join(bundlePath, 'main.js')) &&
      typeof JSON.parse(fs.readFileSync(path.join(bundlePath, 'package.json'), 'utf8')) === 'object'
    );
  } catch {
    return false;
  }
}

interface StagedPluginEntry {
  bundleName: string;
  operation: 'install' | 'update';
  kind: 'backup' | 'incoming' | 'ready' | 'begin' | 'commit' | 'receipt';
  token: string;
  name: string;
}

function parseStagedPluginEntry(entry: string): StagedPluginEntry | undefined {
  const match =
    /^(.*)\.(install|update)-(backup|incoming|ready|begin|commit|receipt)-([^.]+)$/.exec(entry);
  if (!match || !validatePluginName(match[1])) return undefined;
  return {
    bundleName: match[1],
    operation: match[2] as StagedPluginEntry['operation'],
    kind: match[3] as StagedPluginEntry['kind'],
    token: match[4],
    name: entry,
  };
}

function readStagingEntries(stagingRoot: string): string[] {
  try {
    return fs.readdirSync(stagingRoot);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
}

function recoverPluginStaging(
  bundlePath: string,
  stagingRoot: string,
  operation: 'install' | 'update',
  signal: AbortSignal | null = null
): void {
  if (signal?.aborted) throw pluginLifecycleAbortError();
  const rawEntries = readStagingEntries(stagingRoot);
  if (rawEntries.length === 0) {
    removeStagingRootIfEmpty(stagingRoot);
    return;
  }
  const bundleName = path.basename(bundlePath);
  const entries = rawEntries
    .map(parseStagedPluginEntry)
    .filter(
      (entry): entry is StagedPluginEntry =>
        entry?.bundleName === bundleName && entry.operation === operation
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const backups = entries.filter(entry => entry.kind === 'backup');
  const begins = entries.filter(entry => entry.kind === 'begin');
  const commits = entries.filter(entry => entry.kind === 'commit');
  const receipts = entries.filter(entry => entry.kind === 'receipt');
  const pending = entries.filter(entry => entry.kind === 'incoming' || entry.kind === 'ready');
  const latestBackup = backups.at(-1);
  const latestBegin = begins.at(-1);
  const latestCommit = commits.find(entry => latestBackup && entry.token === latestBackup.token);
  const latestReceipt = receipts.find(entry => latestBackup && entry.token === latestBackup.token);
  const uncommittedFirstInstall =
    operation === 'install' &&
    latestBegin !== undefined &&
    !backups.some(entry => entry.token === latestBegin.token) &&
    !commits.some(entry => entry.token === latestBegin.token);
  const shouldRestoreBackup =
    latestBackup !== undefined && (!latestCommit || !hasCorePluginFiles(bundlePath));

  if (shouldRestoreBackup || uncommittedFirstInstall) {
    const recoveryReceipt = shouldRestoreBackup
      ? latestReceipt
      : latestBegin
      ? receipts.find(entry => entry.token === latestBegin.token)
      : undefined;
    if (recoveryReceipt) {
      if (signal?.aborted) throw pluginLifecycleAbortError();
      restorePluginInstallationReceiptSnapshot(
        bundlePath,
        path.join(stagingRoot, recoveryReceipt.name)
      );
    }
    if (signal?.aborted) throw pluginLifecycleAbortError();
    fs.rmSync(bundlePath, { recursive: true, force: true });
    if (shouldRestoreBackup) {
      for (const entry of begins) {
        fs.rmSync(path.join(stagingRoot, entry.name), { force: true });
      }
      renameWithRetry(path.join(stagingRoot, latestBackup.name), bundlePath);
    }
  }
  if (signal?.aborted) throw pluginLifecycleAbortError();
  for (const entry of [...backups, ...pending, ...begins, ...commits]) {
    fs.rmSync(path.join(stagingRoot, entry.name), {
      recursive: true,
      force: true,
    });
  }
  for (const entry of receipts) {
    removePluginInstallationReceiptSnapshot(bundlePath, path.join(stagingRoot, entry.name));
  }
  removeStagingRootIfEmpty(stagingRoot);
}

function discardPluginStaging(
  bundlePath: string,
  stagingRoot: string,
  operation: 'install' | 'update',
  receiptStores: Set<string>
): void {
  const rawEntries = readStagingEntries(stagingRoot);
  if (rawEntries.length === 0) return;
  const bundleName = path.basename(bundlePath);
  const entries = rawEntries
    .map(parseStagedPluginEntry)
    .filter(
      (entry): entry is StagedPluginEntry =>
        entry?.bundleName === bundleName && entry.operation === operation
    );
  for (const entry of entries) {
    if (entry.kind === 'receipt') {
      receiptStores.add(
        removePluginInstallationReceiptSnapshot(bundlePath, path.join(stagingRoot, entry.name))
      );
    } else {
      fs.rmSync(path.join(stagingRoot, entry.name), { recursive: true, force: true });
    }
  }
  removeStagingRootIfEmpty(stagingRoot);
}

/**
 * Lists plugin bundle folder names that currently have staged install or update entries.
 *
 * @internal
 */
export function listStagedPluginBundleNames(destinationFolder: string): string[] {
  const operations = ['install', 'update'] as const;
  const bundleNames = new Set<string>();
  for (const operation of operations) {
    const stagingRoot = path.join(
      destinationFolder,
      operation === 'install' ? '.headlamp-plugin-installs' : '.headlamp-plugin-updates'
    );
    for (const entry of readStagingEntries(stagingRoot).map(parseStagedPluginEntry)) {
      if (entry?.operation === operation) bundleNames.add(entry.bundleName);
    }
  }
  return [...bundleNames];
}

function reconcileAndRemovePluginBundle(
  bundlePath: string,
  beforeRemove?: (folderName: string) => void
): void {
  const destinationFolder = path.dirname(bundlePath);
  if (fs.existsSync(bundlePath)) {
    beforeRemove?.(path.basename(bundlePath));
    fs.rmSync(bundlePath, { recursive: true, force: true });
  }
  const receiptStores = new Set<string>([pluginInstallationReceiptsPath()]);
  discardPluginStaging(
    bundlePath,
    path.join(destinationFolder, '.headlamp-plugin-installs'),
    'install',
    receiptStores
  );
  discardPluginStaging(
    bundlePath,
    path.join(destinationFolder, '.headlamp-plugin-updates'),
    'update',
    receiptStores
  );
  for (const store of receiptStores) {
    removePluginInstallationReceipt(bundlePath, store);
  }
}

/**
 * Reconciles and removes one bundle without touching another plugin's lifecycle transaction.
 *
 * @internal
 */
export function removePluginBundle(
  bundlePath: string,
  beforeRemove?: (folderName: string) => void
): void {
  if (activePluginLifecycleLocks.has(pluginLifecycleKey(bundlePath))) {
    throw new Error('Plugin lifecycle operation in progress');
  }
  const releaseLifecycleLock = acquireDiskPluginLifecycleLockSync(bundlePath);
  try {
    reconcileAndRemovePluginBundle(bundlePath, beforeRemove);
  } finally {
    releaseLifecycleLock();
  }
}

async function recoverAllPluginStaging(
  destinationFolder: string,
  signal: AbortSignal | null = null
): Promise<void> {
  if (signal?.aborted) throw pluginLifecycleAbortError();
  const operations = ['install', 'update'] as const;
  const stagingRoots = operations.map(operation =>
    path.join(
      destinationFolder,
      operation === 'install' ? '.headlamp-plugin-installs' : '.headlamp-plugin-updates'
    )
  );
  for (const bundleName of listStagedPluginBundleNames(destinationFolder)) {
    if (signal?.aborted) throw pluginLifecycleAbortError();
    const bundlePath = path.join(destinationFolder, bundleName);
    const release = await acquirePluginLifecycleLock(bundlePath, signal);
    try {
      for (const [index, operation] of operations.entries()) {
        recoverPluginStaging(bundlePath, stagingRoots[index], operation, signal);
      }
    } finally {
      release();
    }
  }
  for (const stagingRoot of stagingRoots) removeStagingRootIfEmpty(stagingRoot);
}

function stagePluginBundle(
  tempFolder: string,
  stagingRoot: string,
  bundleName: string,
  operation: 'install' | 'update'
): { readyPath: string; token: string } {
  fs.mkdirSync(stagingRoot, { recursive: true });
  const token = crypto.randomBytes(8).toString('hex');
  const incoming = path.join(stagingRoot, `${bundleName}.${operation}-incoming-${token}`);
  const ready = path.join(stagingRoot, `${bundleName}.${operation}-ready-${token}`);
  fs.cpSync(tempFolder, incoming, { recursive: true, force: true });
  renameWithRetry(incoming, ready);
  return { readyPath: ready, token };
}

const pluginLifecycleLocks = new Map<string, Promise<void>>();
const activePluginLifecycleLocks = new Set<string>();

interface PluginLifecycleOwner {
  pid: number;
}

function pluginLifecycleAbortError(): Error {
  const error = new Error('Download cancelled');
  error.name = 'AbortError';
  return error;
}

const LOCK_CONTENTION_CODES = new Set<unknown>(['EEXIST', 'ENOTEMPTY']);
const WINDOWS_LOCK_CONTENTION_CODES = new Set<unknown>(['EPERM', 'EACCES', 'EBUSY']);
const MAX_DISK_LOCK_RETRIES = 10;

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function ensureDirectoryRecordingCreated(dirPath: string): string[] {
  const missing: string[] = [];
  let current = path.resolve(dirPath);
  while (!fs.existsSync(current) && path.dirname(current) !== current) {
    missing.unshift(current);
    current = path.dirname(current);
  }
  const created: string[] = [];
  for (const dir of missing) {
    try {
      fs.mkdirSync(dir);
      created.push(dir);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST' || !fs.existsSync(dir)) throw error;
    }
  }
  return created;
}

function removeEmptyDirectories(dirs: string[]): void {
  for (const dir of [...dirs].reverse()) {
    try {
      fs.rmdirSync(dir);
    } catch {
      break;
    }
  }
}

function diskLifecycleLockPaths(bundlePath: string): {
  root: string;
  lock: string;
} {
  const canonicalBundlePath = pluginLifecycleKey(bundlePath);
  const key = crypto.createHash('sha256').update(canonicalBundlePath).digest('hex');
  const root = path.join(path.dirname(canonicalBundlePath), '.headlamp-plugin-locks');
  return { root, lock: path.join(root, `${key}.lock`) };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
}

function isOwnerFileStale(filePath: string): boolean {
  try {
    const owner = JSON.parse(fs.readFileSync(filePath, 'utf8')) as PluginLifecycleOwner;
    return !Number.isInteger(owner.pid) || !processExists(owner.pid);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    try {
      return Date.now() - fs.statSync(filePath).mtimeMs > 1000;
    } catch {
      return false;
    }
  }
}

function tryReclaimStaleLock(lock: string): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync(lock);
  } catch {
    return false;
  }
  if (entries.length === 0) {
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs <= 1000) return false;
      fs.rmdirSync(lock);
      return true;
    } catch {
      return false;
    }
  }
  const ownerFiles = entries.filter(entry => /^owner(?:-[a-f0-9]+)?\.json$/.test(entry));
  if (ownerFiles.length !== entries.length) return false;
  if (!ownerFiles.every(entry => isOwnerFileStale(path.join(lock, entry)))) return false;
  let unlinkedAny = false;
  for (const entry of ownerFiles) {
    try {
      fs.unlinkSync(path.join(lock, entry));
      unlinkedAny = true;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return false;
    }
  }
  if (!unlinkedAny) return false;
  try {
    fs.rmdirSync(lock);
  } catch {
    // Another contender may already have replaced or removed the empty lock directory.
  }
  return true;
}

function cleanupLockRoot(root: string, createdDirs: string[]): void {
  try {
    fs.rmdirSync(root);
  } catch {
    try {
      for (const entry of fs.readdirSync(root)) {
        if (/\.claim-[a-f0-9]+$/.test(entry)) {
          tryReclaimStaleLock(path.join(root, entry));
        }
      }
      fs.rmdirSync(root);
    } catch {
      return;
    }
  }
  removeEmptyDirectories(createdDirs);
}

type DiskLockAttempt =
  | { status: 'acquired'; release: () => void }
  | { status: 'retry'; error?: unknown }
  | { status: 'contended' };

function isLockContentionError(error: unknown, lock: string): boolean {
  const code = errorCode(error);
  return (
    LOCK_CONTENTION_CODES.has(code) ||
    (WINDOWS_LOCK_CONTENTION_CODES.has(code) && fs.existsSync(lock))
  );
}

function tryAcquireDiskLockOnce(bundlePath: string, createdDirs: string[]): DiskLockAttempt {
  const token = crypto.randomBytes(8).toString('hex');
  const ownerFileName = `owner-${token}.json`;
  let lock = '';
  let claimDir = '';

  try {
    for (const dir of ensureDirectoryRecordingCreated(path.dirname(path.resolve(bundlePath)))) {
      createdDirs.push(dir);
    }
    const paths = diskLifecycleLockPaths(bundlePath);
    const { root } = paths;
    lock = paths.lock;
    claimDir = `${lock}.claim-${token}`;
    try {
      fs.mkdirSync(root);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    fs.mkdirSync(claimDir);
    fs.writeFileSync(
      path.join(claimDir, ownerFileName),
      JSON.stringify({ pid: process.pid } satisfies PluginLifecycleOwner)
    );
    fs.renameSync(claimDir, lock);
    return {
      status: 'acquired',
      release: () => {
        fs.rmSync(path.join(lock, ownerFileName), { force: true });
        try {
          fs.rmdirSync(lock);
        } catch {
          // Another contender may have already replaced or removed the empty lock directory.
        }
        cleanupLockRoot(root, createdDirs);
      },
    };
  } catch (error) {
    if (claimDir) {
      fs.rmSync(claimDir, { recursive: true, force: true });
    }
    if (errorCode(error) === 'ENOENT') return { status: 'retry', error };
    if (!lock || !isLockContentionError(error, lock)) throw error;
    return tryReclaimStaleLock(lock) ? { status: 'retry' } : { status: 'contended' };
  }
}

async function acquireDiskPluginLifecycleLock(
  bundlePath: string,
  signal: AbortSignal | null
): Promise<() => void> {
  if (signal?.aborted) throw pluginLifecycleAbortError();
  const createdDirs: string[] = [];
  let consecutiveRetries = 0;

  try {
    while (true) {
      if (signal?.aborted) throw pluginLifecycleAbortError();
      const attempt = tryAcquireDiskLockOnce(bundlePath, createdDirs);
      if (attempt.status === 'acquired') return attempt.release;
      if (attempt.status === 'retry') {
        if (++consecutiveRetries >= MAX_DISK_LOCK_RETRIES) {
          throw attempt.error ?? new Error('Plugin lifecycle operation in progress');
        }
        if (!attempt.error && consecutiveRetries === 1) continue;
      } else {
        consecutiveRetries = 0;
      }
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timeout);
          reject(pluginLifecycleAbortError());
        };
        const timeout = setTimeout(() => {
          signal?.removeEventListener('abort', abort);
          resolve();
        }, 25);
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
  } catch (error) {
    cleanupLockRoot(diskLifecycleLockPaths(bundlePath).root, createdDirs);
    throw error;
  }
}

function acquireDiskPluginLifecycleLockSync(bundlePath: string): () => void {
  // The public CLI uninstall API is synchronous, so occupied disk locks are rejected rather than
  // awaited while stale owner directories still receive the same recovery treatment.
  const createdDirs: string[] = [];
  const contention = () => new Error('Plugin lifecycle operation in progress');

  try {
    let lastRetryError: unknown;
    for (let retries = 0; retries < MAX_DISK_LOCK_RETRIES; retries++) {
      const attempt = tryAcquireDiskLockOnce(bundlePath, createdDirs);
      if (attempt.status === 'acquired') return attempt.release;
      if (attempt.status === 'retry') {
        lastRetryError = attempt.error;
        continue;
      }
      throw contention();
    }
    throw lastRetryError ?? contention();
  } catch (error) {
    cleanupLockRoot(diskLifecycleLockPaths(bundlePath).root, createdDirs);
    throw error;
  }
}

function pluginLifecycleKey(bundlePath: string): string {
  let current = path.resolve(bundlePath);
  const missing: string[] = [];
  while (true) {
    try {
      const canonical = fs.realpathSync.native(current);
      return path.join(canonical, ...missing);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return path.resolve(bundlePath);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(bundlePath);
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function acquirePluginLifecycleLock(
  bundlePath: string,
  signal: AbortSignal | null
): Promise<() => void> {
  const key = pluginLifecycleKey(bundlePath);
  const previous = pluginLifecycleLocks.get(key) ?? Promise.resolve();
  let releaseCurrent = () => {};
  const current = new Promise<void>(resolve => {
    releaseCurrent = resolve;
  });
  const tail = previous.catch(() => {}).then(() => current);
  pluginLifecycleLocks.set(key, tail);
  let releaseDisk: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        signal?.removeEventListener('abort', abort);
        const error = new Error('Download cancelled');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      previous
        .catch(() => {})
        .then(() => {
          signal?.removeEventListener('abort', abort);
          resolve();
        });
    });
    releaseDisk = await acquireDiskPluginLifecycleLock(bundlePath, signal);
  } catch (error) {
    releaseCurrent();
    tail.then(() => {
      if (pluginLifecycleLocks.get(key) === tail) {
        pluginLifecycleLocks.delete(key);
      }
    });
    throw error;
  }
  activePluginLifecycleLocks.add(key);
  return () => {
    activePluginLifecycleLocks.delete(key);
    releaseDisk?.();
    releaseCurrent();
    if (pluginLifecycleLocks.get(key) === tail) {
      pluginLifecycleLocks.delete(key);
    }
  };
}

/** Installs, updates, lists, and removes Headlamp plugins. */
export class PluginManager {
  /**
   * Installs a plugin from the specified URL.
   * @param {string} URL - The URL of the plugin to install.
   * @param {string} [destinationFolder=defaultUserPluginsDir()] - The folder where the plugin will be installed.
   * @param {string} [headlampVersion=""] - The version of Headlamp for compatibility checking.
   * @param {function} [progressCallback=null] - Optional callback for progress updates.
   * @param {AbortSignal} [signal=null] - Optional AbortSignal for cancellation.
   * @param pluginVersion - Optional Artifact Hub package version to install.
   * @returns {Promise<void>} A promise that resolves when the installation is complete.
   */
  static async install(
    URL: string,
    destinationFolder: string = defaultUserPluginsDir(),
    headlampVersion: string = '',
    progressCallback: null | ProgressCallback = null,
    signal: AbortSignal | null = null,
    pluginVersion = ''
  ): Promise<void> {
    let pluginInfo: ArtifactHubHeadlampPkg | undefined = undefined;
    try {
      pluginInfo = await fetchPluginInfo(URL, progressCallback, signal, pluginVersion, false);
    } catch (e) {
      if (progressCallback) {
        const message = e instanceof Error ? e.message : String(e);
        progressCallback({
          type: 'error',
          message: `${message}. Unable to fetch plugin metadata. Please check the plugin details.`,
        });
      } else {
        throw e;
      }
    }
    if (pluginInfo) {
      return this.installFromPluginPkg(
        pluginInfo,
        destinationFolder,
        headlampVersion,
        progressCallback,
        signal
      );
    }
  }

  /**
   * Installs a plugin from the given plugin data.
   * @param {PluginData} pluginData - The plugin data from which to install the plugin.
   * @param {string} [destinationFolder=defaultUserPluginsDir()] - The folder where the plugin will be installed.
   * @param {string} [headlampVersion=""] - The version of Headlamp for compatibility checking.
   * @param {function} [progressCallback=null] - Optional callback for progress updates.
   * @param {AbortSignal} [signal=null] - Optional AbortSignal for cancellation.
   * @returns {Promise<void>} A promise that resolves when the installation is complete.
   */
  static async installFromPluginPkg(
    pluginData: ArtifactHubHeadlampPkg,
    destinationFolder = defaultUserPluginsDir(),
    headlampVersion = '',
    progressCallback: null | ProgressCallback = null,
    signal: AbortSignal | null = null
  ): Promise<void> {
    let temporaryFolder: string | undefined;
    let releaseLifecycleLock: (() => void) | undefined;
    try {
      if (!validatePluginName(pluginData.name)) {
        throw new Error('Invalid plugin name');
      }
      releaseLifecycleLock = await acquirePluginLifecycleLock(
        path.join(destinationFolder, path.basename(pluginData.name)),
        signal
      );
      if (signal?.aborted) {
        throw new Error('Download cancelled');
      }
      const expectedBundlePath = path.join(destinationFolder, path.basename(pluginData.name));
      const expectedStagingRoot = path.join(destinationFolder, '.headlamp-plugin-installs');
      recoverPluginStaging(expectedBundlePath, expectedStagingRoot, 'install', signal);
      recoverPluginStaging(
        expectedBundlePath,
        path.join(destinationFolder, '.headlamp-plugin-updates'),
        'update',
        signal
      );
      const [name, tempFolder, executablePaths] = await downloadExtractArchive(
        pluginData,
        headlampVersion,
        progressCallback,
        signal
      );
      temporaryFolder = tempFolder;

      // sleep(2000);  // comment out for testing

      // create the destination folder if it doesn't exist
      if (!fs.existsSync(destinationFolder)) {
        fs.mkdirSync(destinationFolder, { recursive: true });
      }
      // move the plugin to the destination folder
      const bundlePath = path.join(destinationFolder, path.basename(name));
      const stagingRoot = path.join(destinationFolder, '.headlamp-plugin-installs');
      if (bundlePath !== expectedBundlePath) {
        recoverPluginStaging(bundlePath, stagingRoot, 'install', signal);
        recoverPluginStaging(
          bundlePath,
          path.join(destinationFolder, '.headlamp-plugin-updates'),
          'update',
          signal
        );
      }
      const { readyPath, token } = stagePluginBundle(
        tempFolder,
        stagingRoot,
        path.basename(bundlePath),
        'install'
      );
      const backupPath = fs.existsSync(bundlePath)
        ? path.join(stagingRoot, `${path.basename(bundlePath)}.install-backup-${token}`)
        : null;
      const beginPath = path.join(
        stagingRoot,
        `${path.basename(bundlePath)}.install-begin-${token}`
      );
      const commitPath = path.join(
        stagingRoot,
        `${path.basename(bundlePath)}.install-commit-${token}`
      );
      const receiptMarkerPath = path.join(
        stagingRoot,
        `${path.basename(bundlePath)}.install-receipt-${token}`
      );
      const receiptSnapshotSaved = savePluginInstallationReceiptSnapshot(
        bundlePath,
        receiptMarkerPath
      );
      let backupMoved = false;
      try {
        if (backupPath) {
          fs.mkdirSync(stagingRoot, { recursive: true });
          renameWithRetry(bundlePath, backupPath);
          backupMoved = true;
        } else {
          fs.writeFileSync(beginPath, JSON.stringify({ pid: process.pid }));
        }
        renameWithRetry(readyPath, bundlePath);
        try {
          await recordPluginExecutableIntegrity(bundlePath, executablePaths);
          if (installationIntegrityEnabled) {
            await recordPluginInstallationIntegrity(bundlePath, {
              repository: pluginData.repository.name,
              package: pluginData.name,
              packageId: pluginData.packageId,
              repositoryId: pluginData.repository.repositoryId,
            });
          }
          fs.writeFileSync(commitPath, JSON.stringify({ pid: process.pid }));
        } catch (error) {
          fs.rmSync(bundlePath, { recursive: true, force: true });
          throw error;
        }
        if (backupPath) {
          try {
            fs.rmSync(backupPath, { recursive: true, force: true });
            fs.rmSync(beginPath, { force: true });
            fs.rmSync(commitPath, { force: true });
            if (receiptSnapshotSaved) {
              removePluginInstallationReceiptSnapshot(bundlePath, receiptMarkerPath);
            }
          } catch (error) {
            console.error(`Failed to remove plugin installation backup ${backupPath}:`, error);
          }
        } else {
          fs.rmSync(beginPath, { force: true });
          fs.rmSync(commitPath, { force: true });
          if (receiptSnapshotSaved) {
            removePluginInstallationReceiptSnapshot(bundlePath, receiptMarkerPath);
          }
        }
      } catch (error) {
        fs.rmSync(readyPath, { recursive: true, force: true });
        if (receiptSnapshotSaved) {
          restorePluginInstallationReceiptSnapshot(bundlePath, receiptMarkerPath);
        }
        if (!backupPath || backupMoved) {
          fs.rmSync(bundlePath, { recursive: true, force: true });
        }
        fs.rmSync(beginPath, { force: true });
        if (backupPath && fs.existsSync(backupPath)) {
          renameWithRetry(backupPath, bundlePath);
        }
        fs.rmSync(commitPath, { force: true });
        if (receiptSnapshotSaved) {
          removePluginInstallationReceiptSnapshot(bundlePath, receiptMarkerPath);
        }
        throw error;
      }
      removeStagingRootIfEmpty(stagingRoot);
      if (progressCallback) {
        progressCallback({ type: 'success', message: 'Plugin Installed' });
      }

      // Add plugin bin directories to PATH
      if (validPluginBinFolder(path.basename(name), 'user')) {
        const binPath = path.join(destinationFolder, path.basename(name), 'bin');
        addToPath([binPath], 'installed plugin');
      }
    } catch (e) {
      if (progressCallback) {
        progressCallback({
          type: 'error',
          message: e instanceof Error ? e.message : String(e),
        });
      } else {
        throw e;
      }
    } finally {
      releaseLifecycleLock?.();
      if (temporaryFolder) {
        fs.rmSync(path.dirname(temporaryFolder), {
          recursive: true,
          force: true,
        });
      }
    }
  }

  // progress function type that takes ProgressResp as argument and returns void
  // type ProgressCallback = (progress: ProgressResp) => void;
  /**
   * Updates an installed plugin to the latest version.
   * @param {string} pluginName - The name of the plugin to update.
   * @param {string} [destinationFolder=defaultUserPluginsDir()] - The folder where the plugin is installed.
   * @param {string} [headlampVersion=""] - The version of Headlamp for compatibility checking.
   * @param {null | ProgressCallback} [progressCallback=null] - Optional callback for progress updates.
   * @param {AbortSignal} [signal=null] - Optional AbortSignal for cancellation.
   * @returns {Promise<void>} A promise that resolves when the update is complete.
   */
  static async update(
    pluginName: string,
    destinationFolder: string = defaultUserPluginsDir(),
    headlampVersion: string = '',
    progressCallback: null | ProgressCallback = null,
    signal: AbortSignal | null = null
  ): Promise<void> {
    let temporaryFolder: string | undefined;
    let releaseLifecycleLock: (() => void) | undefined;
    try {
      await recoverAllPluginStaging(destinationFolder, signal);
      if (signal?.aborted) throw pluginLifecycleAbortError();
      // list reports its result through a callback that ends the operation, so keep it
      // silent here and forward only update progress to the caller.
      const installedPlugins = PluginManager.list(destinationFolder);
      if (!installedPlugins) {
        throw new Error('InstalledPlugins not found');
      }
      const plugin = installedPlugins.find(p => p.pluginName === pluginName);
      if (!plugin) {
        throw new Error('Plugin not found');
      }

      const pluginDir = path.join(destinationFolder, plugin.folderName);
      releaseLifecycleLock = await acquirePluginLifecycleLock(pluginDir, signal);
      if (signal?.aborted) {
        throw new Error('Download cancelled');
      }
      recoverPluginStaging(
        pluginDir,
        path.join(destinationFolder, '.headlamp-plugin-updates'),
        'update',
        signal
      );
      recoverPluginStaging(
        pluginDir,
        path.join(destinationFolder, '.headlamp-plugin-installs'),
        'install',
        signal
      );
      // read the package.json of the plugin
      const packageJsonPath = path.join(pluginDir, 'package.json');
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

      const pluginData = await fetchPluginInfo(
        plugin.artifacthubURL,
        progressCallback,
        signal,
        '',
        false
      );

      const latestVersion = pluginData.version;
      const currentVersion = packageJson.artifacthub.version;
      // Keep semver out of the main-process heap until a plugin update is requested.
      const { default: semver } = await import('semver');

      if (semver.lte(latestVersion, currentVersion)) {
        throw new Error('No updates available');
      }

      // eslint-disable-next-line no-unused-vars
      const [_, tempFolder, executablePaths] = await downloadExtractArchive(
        pluginData,
        headlampVersion,
        progressCallback,
        signal
      );
      temporaryFolder = tempFolder;

      // sleep(2000);  // comment out for testing

      // create the destination folder if it doesn't exist
      if (!fs.existsSync(destinationFolder)) {
        fs.mkdirSync(destinationFolder, { recursive: true });
      }

      const updateRoot = path.join(destinationFolder, '.headlamp-plugin-updates');
      const { readyPath, token } = stagePluginBundle(
        tempFolder,
        updateRoot,
        plugin.folderName,
        'update'
      );
      const backupDir = path.join(updateRoot, `${plugin.folderName}.update-backup-${token}`);
      const commitPath = path.join(updateRoot, `${plugin.folderName}.update-commit-${token}`);
      const receiptMarkerPath = path.join(
        updateRoot,
        `${plugin.folderName}.update-receipt-${token}`
      );
      const receiptSnapshotSaved = savePluginInstallationReceiptSnapshot(
        pluginDir,
        receiptMarkerPath
      );
      renameWithRetry(pluginDir, backupDir);
      try {
        renameWithRetry(readyPath, pluginDir);
        await recordPluginExecutableIntegrity(pluginDir, executablePaths);
        if (installationIntegrityEnabled) {
          await recordPluginInstallationIntegrity(pluginDir, {
            repository: pluginData.repository.name,
            package: pluginData.name,
            packageId: pluginData.packageId,
            repositoryId: pluginData.repository.repositoryId,
          });
        }
        fs.writeFileSync(commitPath, JSON.stringify({ pid: process.pid }));
      } catch (error) {
        fs.rmSync(readyPath, { recursive: true, force: true });
        if (receiptSnapshotSaved) {
          restorePluginInstallationReceiptSnapshot(pluginDir, receiptMarkerPath);
        }
        fs.rmSync(pluginDir, { recursive: true, force: true });
        renameWithRetry(backupDir, pluginDir);
        if (receiptSnapshotSaved) {
          removePluginInstallationReceiptSnapshot(pluginDir, receiptMarkerPath);
        }
        throw error;
      }
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
        fs.rmSync(commitPath, { force: true });
        if (receiptSnapshotSaved) {
          removePluginInstallationReceiptSnapshot(pluginDir, receiptMarkerPath);
        }
      } catch (error) {
        console.warn('Failed to remove plugin update backup:', error);
      }
      removeStagingRootIfEmpty(updateRoot);
      if (progressCallback) {
        progressCallback({ type: 'success', message: 'Plugin Updated' });
      }
    } catch (e) {
      if (progressCallback) {
        progressCallback({
          type: 'error',
          message: e instanceof Error ? e.message : String(e),
        });
      } else {
        throw e;
      }
    } finally {
      releaseLifecycleLock?.();
      if (temporaryFolder) {
        fs.rmSync(path.dirname(temporaryFolder), {
          recursive: true,
          force: true,
        });
      }
    }
  }

  /**
   * Uninstalls a plugin from the specified folder.
   * @param {string} name - The name of the plugin to uninstall.
   * @param {string} [folder=defaultUserPluginsDir()] - The folder where the plugin is installed.
   * @param {function} [progressCallback=null] - Optional callback for progress updates.
   * @param {function} [beforeRemove] - Optional cleanup that runs with the bundle's folder name
   * before the bundle is deleted. If it throws, the bundle is kept and the uninstall fails, so a
   * retry can find the bundle and run the cleanup again.
   * @returns {void}
   */
  static uninstall(
    name: string,
    folder = defaultUserPluginsDir(),
    progressCallback: null | ProgressCallback = null,
    beforeRemove?: (folderName: string) => void
  ): void {
    try {
      // list reports its result through a callback that ends the operation, so keep it
      // silent here and forward only uninstall progress to the caller.
      const installedPlugins = PluginManager.list(folder);
      if (!installedPlugins) {
        throw new Error('InstalledPlugins not found');
      }
      const plugin = installedPlugins.find(p => p.pluginName === name);
      if (!plugin) {
        throw new Error('Plugin not found');
      }

      const pluginDir = path.join(folder, plugin.folderName);
      if (activePluginLifecycleLocks.has(pluginLifecycleKey(pluginDir))) {
        throw new Error('Plugin lifecycle operation in progress');
      }
      const releaseLifecycleLock = acquireDiskPluginLifecycleLockSync(pluginDir);
      try {
        if (!checkValidPluginFolder(pluginDir)) {
          throw new Error('Invalid plugin folder');
        }
        reconcileAndRemovePluginBundle(pluginDir, beforeRemove);
      } finally {
        releaseLifecycleLock();
      }
      if (progressCallback) {
        progressCallback({ type: 'success', message: 'Plugin Uninstalled' });
      }
    } catch (e) {
      if (progressCallback) {
        progressCallback({
          type: 'error',
          message: e instanceof Error ? e.message : String(e),
        });
      } else {
        throw e;
      }
    }
  }

  /**
   * Lists all valid plugins in the specified folder.
   * @param {string} [folder=defaultUserPluginsDir()] - The folder to list plugins from.
   * @param {function} [progressCallback=null] - Optional callback for progress updates. When set, the result is sent to this callback and the method returns undefined.
   * @returns {Array<object> | void} An array of objects representing valid plugins, or undefined when a progress callback is provided.
   */
  static list(
    folder = defaultUserPluginsDir(),
    progressCallback: null | ProgressCallback = null
  ): PluginData[] | void {
    try {
      const pluginsData: PluginData[] = [];
      if (!fs.existsSync(folder)) {
        if (progressCallback) {
          progressCallback({
            type: 'success',
            message: 'No plugins folder found',
            data: [],
          });
          return;
        }
        return pluginsData;
      }

      // Read all entries in the specified folder
      const entries = fs.readdirSync(folder, { withFileTypes: true });

      // Filter out directories (plugins)
      const pluginFolders = entries.filter(entry => entry.isDirectory());

      // Iterate through each plugin folder
      for (const pluginFolder of pluginFolders) {
        const pluginDir = path.join(folder, pluginFolder.name);

        if (checkValidPluginFolder(pluginDir)) {
          // Read package.json to get the plugin name and version
          const packageJsonPath = path.join(pluginDir, 'package.json');
          const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
          const pluginName = packageJson.name || pluginFolder.name;
          const pluginTitle = packageJson.artifacthub?.title || pluginName;
          const pluginVersion = packageJson.version || '';
          const artifacthubURL = packageJson.artifacthub?.url || '';
          const repoName = packageJson.artifacthub?.repoName || '';
          const author = packageJson.artifacthub?.author || '';
          const artifacthubVersion = packageJson.artifacthub
            ? packageJson.artifacthub.version || ''
            : '';
          // Store plugin data (folder name and plugin name)
          pluginsData.push({
            pluginName,
            pluginTitle,
            pluginVersion,
            folderName: pluginFolder.name,
            artifacthubURL: artifacthubURL,
            repoName: repoName,
            author: author,
            artifacthubVersion: artifacthubVersion,
          });
        }
      }

      if (progressCallback) {
        progressCallback({
          type: 'success',
          message: 'Plugins Listed',
          data: pluginsData,
        });
      } else {
        return pluginsData;
      }
    } catch (e) {
      if (progressCallback) {
        progressCallback({
          type: 'error',
          message: e instanceof Error ? e.message : String(e),
        });
      } else {
        throw e;
      }
    }
  }

  /**
   * Fetches and validates Artifact Hub metadata for a plugin.
   *
   * @param URL - Artifact Hub package URL.
   * @param options - Optional progress, cancellation, and version selection.
   * @returns Installer-ready metadata for the requested package.
   */
  static async fetchPluginInfo(
    URL: string,
    options: {
      progressCallback?: null | ProgressCallback;
      signal?: AbortSignal | null;
      pluginVersion?: string;
    } = {}
  ): Promise<ArtifactHubHeadlampPkg> {
    const { progressCallback = null, signal = null, pluginVersion = '' } = options;
    return fetchPluginInfo(URL, progressCallback, signal, pluginVersion, true);
  }
}

/**
 * Checks the plugin name is a valid one.
 *
 * Look for "..", "/", or "\" in the plugin name.
 *
 * @param {string} pluginName
 *
 * @returns true if the name is valid.
 */
function validatePluginName(pluginName: string): boolean {
  const invalidPattern = /[\/\\]|(\.\.)/;
  return (
    typeof pluginName === 'string' &&
    pluginName.length > 0 &&
    pluginName !== '.' &&
    !invalidPattern.test(pluginName) &&
    !/[\u0000-\u001f\u007f]/.test(pluginName)
  );
}

/**
 * Normalizes and validates a SHA-256 checksum annotation.
 *
 * @param checksum - Lowercase, uppercase, or prefixed SHA-256 digest.
 * @returns Lowercase 64-character hexadecimal digest.
 * @throws When the value is not a valid SHA-256 digest.
 */
export function normalizeChecksum(checksum: string): string {
  const normalized = checksum
    .trim()
    .replace(/^sha256:/i, '')
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(
      'Invalid checksum. Expected a SHA-256 hex digest like "sha256:<64 hex chars>".'
    );
  }
  return normalized;
}

/**
 * @param {string} archiveURL - the one to validate
 * @returns true if the archiveURL looks good.
 */
export function validateArchiveURL(archiveURL: string): boolean {
  const githubRegex = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(releases|archive)\/.*$/;
  const bitbucketRegex = /^https:\/\/bitbucket\.org\/[^/]+\/[^/]+\/(downloads|get)\/.*$/;
  const gitlabRegex = /^https:\/\/gitlab\.com\/[^/]+\/[^/]+\/(-\/archive|releases)\/.*$/;
  // For testing purposes, we allow localhost URLs.
  const localRegex = /^https?:\/\/localhost(:\d+)?\/.*$/;

  const urlGood =
    githubRegex.test(archiveURL) || bitbucketRegex.test(archiveURL) || gitlabRegex.test(archiveURL);

  if (localhostDownloadsEnabledForTesting) {
    return urlGood || localRegex.test(archiveURL);
  }
  return urlGood;
}

/**
 * Downloads and extracts a plugin archive from the specified plugin package.
 * @param pluginInfo - The plugin package data.
 * @param headlampVersion - The version of Headlamp for compatibility checking.
 * @param progressCallback - A callback function for reporting progress.
 * @param signal - An optional AbortSignal for cancellation.
 * @returns The plugin name, temporary bundle path, and installed executable paths.
 * @throws When package validation, download, extraction, or executable installation fails.
 */
async function downloadExtractArchive(
  pluginInfo: ArtifactHubHeadlampPkg,
  headlampVersion: string,
  progressCallback: ProgressCallback | null,
  signal: AbortSignal | null
): Promise<[string, string, string[]]> {
  // fetch plugin metadata
  if (signal && signal.aborted) {
    throw new Error('Download cancelled');
  }

  const pluginName = pluginInfo.name;
  if (!validatePluginName(pluginName)) {
    throw new Error('Invalid plugin name');
  }

  // Check if the plugin is compatible with the current Headlamp version
  if (headlampVersion) {
    // Compatibility checks are optional, so load semver only when one is required.
    const { default: semver } = await import('semver');
    if (progressCallback) {
      progressCallback({
        type: 'info',
        message: 'Checking compatibility with Headlamp version',
      });
    }
    if (semver.satisfies(headlampVersion, pluginInfo.versionCompat)) {
      if (progressCallback) {
        progressCallback({
          type: 'info',
          message: 'Headlamp version is compatible',
        });
      }
    } else {
      throw new Error('Headlamp version is not compatible with the plugin');
    }
  }

  if (signal && signal.aborted) {
    throw new Error('Download cancelled');
  }

  // Create temporary folder for extraction
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-plugin-temp-'));
  const tempFolder = path.join(tempDir, pluginName);
  fs.mkdirSync(tempFolder, { recursive: true });

  // First, download and extract the main archive
  if (progressCallback) {
    progressCallback({
      type: 'info',
      message: 'Downloading main plugin archive',
    });
  }

  try {
    await downloadAndExtractSingleArchive(
      pluginInfo.archiveURL,
      pluginInfo.archiveChecksum,
      tempFolder,
      progressCallback,
      signal
    );
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }

  try {
    const mainPath = path.join(tempFolder, 'main.js');
    const packagePath = path.join(tempFolder, 'package.json');
    if (!fs.lstatSync(mainPath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('main.js must be a file');
    }
    if (!fs.lstatSync(packagePath, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('package.json must be a file');
    }
    let packageJson: Record<string, unknown>;
    try {
      packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    } catch {
      throw new Error('package.json must contain valid JSON');
    }
    const { default: semver } = await import('semver');
    if (
      !packageJson ||
      Array.isArray(packageJson) ||
      typeof packageJson.name !== 'string' ||
      !packageJson.name.trim() ||
      typeof packageJson.version !== 'string' ||
      !semver.valid(packageJson.version)
    ) {
      throw new Error('package.json must contain a nonempty name and a valid version');
    }
    await pluginBundleFiles(tempFolder);
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error(
      `Invalid plugin archive: ${error instanceof Error ? error.message : String(error)}. ` +
        'Rebuild the plugin package and publish a corrected archive.'
    );
  }

  if (signal?.aborted) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error('Download cancelled');
  }

  let executablePaths: string[];
  try {
    executablePaths = await downloadExtraFiles(
      pluginInfo.extraFiles,
      tempFolder,
      progressCallback,
      signal
    );
  } catch (error) {
    fs.rmSync(path.dirname(tempFolder), { recursive: true, force: true });
    throw error;
  }

  try {
    updatePluginPackage(tempFolder, packageJson => {
      packageJson.artifacthub = {
        name: pluginName,
        title: pluginInfo.display_name,
        url: `https://artifacthub.io/packages/headlamp/${pluginInfo.repository.name}/${pluginName}`,
        version: pluginInfo.version,
        repoName: pluginInfo.repository.name,
        author: pluginInfo.repository.user_alias,
      };
      packageJson.isManagedByHeadlampPlugin = true;
    });
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }

  return [pluginName, tempFolder, executablePaths];
}

/**
 * Gets the platform-specific extra files that match the current platform and architecture.
 * Also returns the current platform and architecture as a string.
 *
 * @param extraFiles - The extra files to filter.
 * @returns An object containing the current platform and architecture as a string, and the matching extra files.
 */
export function getMatchingExtraFiles(extraFiles: ArtifactHubHeadlampPkg['extraFiles']): {
  currentArchString: string;
  matchingExtraFiles: ExtraFile[];
} {
  const currentPlatform = os.platform();
  const currentArch = os.arch();
  const currentArchString = `${currentPlatform}/${currentArch}`;

  return {
    currentArchString: currentArchString,
    matchingExtraFiles: Object.values(extraFiles || {}).filter(
      file => file.arch.toLowerCase() === currentArchString.toLowerCase()
    ),
  };
}

/**
 * Downloads and extracts platform-specific extra files if they match the current platform and architecture.
 *
 * @param extraFiles - The extra files to download and extract. @see ExtraFile
 * @param extractFolder - Folder where files should be extracted
 * @param progressCallback - Callback for progress updates
 * @param signal - Signal for cancellation
 * @returns Platform-independent paths for the executables placed under the bundle's `bin` folder.
 * @throws When a matching extra file cannot be downloaded, verified, extracted, or moved.
 */
async function downloadExtraFiles(
  extraFiles: ArtifactHubHeadlampPkg['extraFiles'],
  extractFolder: string,
  progressCallback: null | ProgressCallback,
  signal: AbortSignal | null
): Promise<string[]> {
  if (!extraFileDownloadsEnabled || !extraFiles || Object.keys(extraFiles).length === 0) {
    return [];
  }
  const { matchingExtraFiles, currentArchString } = getMatchingExtraFiles(extraFiles);

  if (matchingExtraFiles.length === 0) {
    if (progressCallback) {
      progressCallback({
        type: 'info',
        message: `No extra files found for platform ${currentArchString}`,
      });
    }
    return [];
  }

  const executablePaths = new Set<string>();

  // Make sure bin directory exists
  const binDir = path.join(extractFolder, 'bin');
  if (!fs.existsSync(binDir)) {
    fs.mkdirSync(binDir, { recursive: true });
  }

  // Download and extract each matching file
  for (const file of matchingExtraFiles) {
    if (signal && signal.aborted) {
      throw new Error('Download cancelled');
    }

    const outputMappings = Object.values(file.output).flatMap(value => {
      if (!value.output || !value.input) {
        return [];
      }
      const outputPath =
        os.platform() === 'win32' && !value.output.endsWith('.js') && !value.output.endsWith('.exe')
          ? `${value.output}.exe`
          : value.output;
      return [
        {
          inputFile: resolveExtraFilePath(binDir, value.input, 'input'),
          logicalOutput:
            os.platform() === 'win32' && value.output.endsWith('.exe')
              ? value.output.slice(0, -'.exe'.length)
              : value.output,
          outputFile: resolveExtraFilePath(binDir, outputPath, 'output'),
        },
      ];
    });

    if (progressCallback) {
      progressCallback({
        type: 'info',
        message: `Downloading platform-specific file for ${file.arch}: ${path.basename(file.url)}`,
      });
    }

    try {
      await downloadAndExtractSingleArchive(
        file.url,
        file.checksum,
        binDir,
        progressCallback,
        signal,
        0 // tarStrip
      );
      await pluginBundleFiles(binDir);
    } catch (e) {
      const message = `Failed to download extra file ${file.url}: ${
        e instanceof Error ? e.message : String(e)
      }`;
      progressCallback?.({ type: 'error', message });
      throw new Error(message);
    }
    if (signal?.aborted) {
      throw new Error('Download cancelled');
    }
    // move the files to the correct output location
    for (const { inputFile, logicalOutput, outputFile } of outputMappings) {
      if (inputFile !== outputFile) {
        fs.copyFileSync(inputFile, outputFile);
        fs.rmSync(inputFile);

        // remove the input file folder... if it's empty
        const inputDir = path.dirname(inputFile);
        if (inputDir !== binDir && fs.readdirSync(inputDir).length === 0) {
          fs.rmdirSync(inputDir);
        }
      }
      executablePaths.add(path.posix.join('bin', logicalOutput));

      if (progressCallback) {
        progressCallback({
          type: 'info',
          message: `Moved platform-specific file to ${outputFile}`,
        });
      }
    }
  }

  if (progressCallback) {
    progressCallback({
      type: 'info',
      message: `Downloaded ${matchingExtraFiles.length} extra files for ${currentArchString}`,
    });
  }
  return [...executablePaths];
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
}

function isPrivateOrReservedIPv4(hostname: string): boolean {
  if (!net.isIPv4(hostname)) {
    return false;
  }
  const [a, b] = hostname.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function parseIPv6Hextets(ip: string): number[] | null {
  if (!net.isIPv6(ip)) {
    return null;
  }
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  let normalized = ip;
  if (tail.includes('.')) {
    const [a, b, c, d] = tail.split('.').map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const [headStr, tailStr = ''] = normalized.split('::');
  const head = headStr ? headStr.split(':') : [];
  const rest = tailStr ? tailStr.split(':') : [];
  const missing = 8 - head.length - rest.length;
  return [
    ...head.map(part => parseInt(part, 16)),
    ...Array<number>(missing).fill(0),
    ...rest.map(part => parseInt(part, 16)),
  ];
}

function isPrivateOrReservedIPv6(ip: string): boolean {
  const hextets = parseIPv6Hextets(ip);
  if (!hextets) {
    return false;
  }
  // Unspecified (::), loopback (::1), IPv4-compatible, and IPv4-mapped (::ffff:0:0/96)
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    (hextets[5] === 0 || hextets[5] === 0xffff)
  ) {
    const ipv4 = `${(hextets[6] >> 8) & 0xff}.${hextets[6] & 0xff}.${(hextets[7] >> 8) & 0xff}.${
      hextets[7] & 0xff
    }`;
    return isPrivateOrReservedIPv4(ipv4);
  }
  // Link-local (fe80::/10), unique local (fc00::/7), and multicast (ff00::/8)
  return (
    (hextets[0] & 0xffc0) === 0xfe80 ||
    (hextets[0] & 0xfe00) === 0xfc00 ||
    (hextets[0] & 0xff00) === 0xff00
  );
}

function isPrivateOrReservedIP(ip: string): boolean {
  return isPrivateOrReservedIPv4(ip) || isPrivateOrReservedIPv6(ip);
}

function isDisallowedRedirectHost(rawHostname: string): boolean {
  const hostname = normalizeHostname(rawHostname);
  if (!hostname) {
    return true;
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    return true;
  }
  return isPrivateOrReservedIP(hostname);
}

function validateArchiveRedirectURL(location: string, currentURL: string): string {
  let targetURL: URL;
  try {
    targetURL = new URL(location, currentURL);
  } catch {
    throw new Error(`Disallowed archive redirect target: ${location}`);
  }

  if (targetURL.protocol !== 'http:' && targetURL.protocol !== 'https:') {
    throw new Error(`Unsupported archive redirect scheme: ${targetURL.protocol}`);
  }
  if (targetURL.username || targetURL.password) {
    throw new Error('Disallowed archive redirect with embedded credentials.');
  }

  const hasTrailingDot = targetURL.hostname.endsWith('.');
  const normalizedHost = normalizeHostname(targetURL.hostname);
  const isTestLocalhost =
    localhostDownloadsEnabledForTesting &&
    !hasTrailingDot &&
    (normalizedHost === 'localhost' || normalizedHost === '127.0.0.1' || normalizedHost === '::1');

  if (targetURL.protocol !== 'https:' && !isTestLocalhost) {
    throw new Error(`Disallowed archive redirect downgrade to ${targetURL.protocol}`);
  }
  if (!isTestLocalhost && isDisallowedRedirectHost(targetURL.hostname)) {
    throw new Error(`Disallowed archive redirect target host: ${targetURL.hostname}`);
  }
  if (!net.isIP(normalizedHost) && hasTrailingDot) {
    targetURL.hostname = normalizedHost;
  }

  return targetURL.toString();
}

async function resolveValidatedArchiveTarget(
  url: string
): Promise<{ url: string; addresses: dns.LookupAddress[] }> {
  const validatedURL = validateArchiveRedirectURL(url, url);
  const parsed = new URL(validatedURL);
  const host = normalizeHostname(parsed.hostname);
  const ipFamily = net.isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    return { url: validatedURL, addresses: [{ address: host, family: ipFamily }] };
  }

  const isTestLocalhost = localhostDownloadsEnabledForTesting && host === 'localhost';
  const resolved = await dns.promises.lookup(host, { all: true });
  if (!isTestLocalhost) {
    if (resolved.length === 0) {
      throw new Error(`Disallowed archive redirect target host: ${host}`);
    }
    for (const entry of resolved) {
      if (isPrivateOrReservedIP(normalizeHostname(entry.address))) {
        throw new Error(
          `Disallowed archive target host ${host} resolved to private address: ${entry.address}`
        );
      }
    }
  }
  return { url: validatedURL, addresses: resolved };
}

function isNativeGlobalFetch(): boolean {
  const fn = globalThis.fetch;
  if (typeof fn !== 'function' || fn.name !== 'fetch') {
    return false;
  }
  const source = Function.prototype.toString.call(fn);
  return source.includes('undici') || source.includes('[native code]');
}

async function performPinnedFetch(
  url: string,
  addresses: dns.LookupAddress[],
  signal: AbortSignal | null
): Promise<Response> {
  const parsed = new URL(url);
  const transport = parsed.protocol === 'https:' ? https : http;
  const pinnedLookup = (
    _hostname: string,
    opts: dns.LookupOptions,
    cb: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => void
  ) => {
    const candidates = opts.family
      ? addresses.filter(entry => entry.family === opts.family)
      : addresses;
    if (candidates.length === 0) {
      cb(new Error(`No pinned address available for IPv${opts.family}`), '');
      return;
    }
    if (opts.all) {
      cb(
        null,
        candidates.map(entry => ({ ...entry }))
      );
      return;
    }
    cb(null, candidates[0].address, candidates[0].family);
  };

  return await new Promise<Response>((resolve, reject) => {
    const req = transport.request(
      parsed,
      {
        method: 'GET',
        lookup: pinnedLookup as unknown as typeof dns.lookup,
        signal: signal ?? undefined,
      },
      res => {
        const status = res.statusCode ?? 200;
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) {
              headers.append(key, item);
            }
          } else if (value !== undefined) {
            headers.set(key, value);
          }
        }
        const isNullBody = status === 204 || status === 205 || (status >= 300 && status < 400);
        if (isNullBody) {
          // Destroy unused redirect/null-body streams instead of draining unbounded payloads.
          res.destroy();
        }
        try {
          const body = isNullBody
            ? null
            : (Readable.toWeb(res) as unknown as ConstructorParameters<typeof Response>[0]);
          resolve(new Response(body, { status, headers }));
        } catch (error) {
          res.destroy();
          reject(error);
        }
      }
    );
    req.on('error', reject);
    req.end();
  });
}

export async function fetchPinnedArchiveWithRetry(
  url: string,
  addresses: dns.LookupAddress[],
  signal: AbortSignal | null = null,
  maxRetries = 3
): Promise<Response> {
  return retryRequest(() => performPinnedFetch(url, addresses, signal), signal, maxRetries);
}

async function fetchArchiveHop(
  target: { url: string; addresses: dns.LookupAddress[] },
  signal: AbortSignal | null
): Promise<Response> {
  try {
    if (isNativeGlobalFetch()) {
      return await fetchPinnedArchiveWithRetry(target.url, target.addresses, signal);
    }
    return await fetchWithRetry(target.url, {
      redirect: 'manual',
      signal,
    });
  } catch (err) {
    const tlsCode = extractTlsErrorCode(err, TLS_ERROR_CODES);
    if (tlsCode) {
      throw new Error(
        `TLS certificate verification failed (${tlsCode}). This may be due to a corporate TLS-inspecting proxy. ` +
          'Ensure the proxy root CA is trusted by your OS certificate store, or configure a custom CA bundle (settings.json: customCAPath).',
        { cause: err }
      );
    }
    throw new Error('Failed to fetch archive. Please check the URL and your network connection.', {
      cause: err,
    });
  }
}

async function fetchArchiveResponse(
  archiveURL: string,
  signal: AbortSignal | null
): Promise<Response> {
  let currentURL = archiveURL;
  for (let redirects = 0; ; redirects += 1) {
    const target = await resolveValidatedArchiveTarget(currentURL);
    const response = await fetchArchiveHop(target, signal);
    const status = response.status;
    if (status >= 300 && status < 400) {
      await response.body?.cancel().catch(() => {});
      if (redirects >= MAX_ARCHIVE_REDIRECTS) {
        throw new Error(
          `Too many redirects while downloading archive (max ${MAX_ARCHIVE_REDIRECTS}).`
        );
      }
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (${status}) missing Location header.`);
      }
      currentURL = validateArchiveRedirectURL(location, target.url);
      continue;
    }
    return response;
  }
}

async function readBoundedArchiveBuffer(
  response: Response,
  maxDownloadBytes: number
): Promise<Buffer> {
  const contentLengthHeader = response.headers?.get?.('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxDownloadBytes) {
      const body = response.body as { cancel?: () => Promise<void> } | null;
      await body?.cancel?.()?.catch?.(() => {});
      throw new Error(`Archive exceeds download size limit of ${maxDownloadBytes} bytes.`);
    }
  }

  if (!response.body) {
    throw new Error('Download empty');
  }

  const archChunks: Uint8Array[] = [];
  let archBufferLength = 0;

  // @ts-ignore this code is using Node.js stream API, and it works.
  for await (const chunk of response.body) {
    archBufferLength += chunk.length;
    if (archBufferLength > maxDownloadBytes) {
      throw new Error(`Archive exceeds download size limit of ${maxDownloadBytes} bytes.`);
    }
    archChunks.push(chunk);
  }

  return Buffer.concat(archChunks, archBufferLength);
}

/**
 * Downloads and extracts a single archive file.
 *
 * Supports both tar.gz archives and plain files (e.g., binaries).
 *
 * @param archiveURL - URL of the archive or file to download
 * @param checksum - Expected checksum of the archive or file
 * @param extractFolder - Folder where the archive or file should be extracted/saved
 * @param progressCallback - Callback for progress updates
 * @param signal - Signal for cancellation
 * @param tarStrip - Number of leading path components to strip from the archive (only for tar.gz)
 */
async function downloadAndExtractSingleArchive(
  archiveURL: string,
  archiveChecksum: string,
  extractFolder: string,
  progressCallback: null | ProgressCallback,
  signal: AbortSignal | null,
  tarStrip = 1
): Promise<void> {
  if (!validateArchiveURL(archiveURL)) {
    throw new Error('Invalid plugin/archive-url:' + archiveURL);
  }

  if (!archiveURL || !archiveChecksum) {
    throw new Error('Invalid plugin metadata. Please check the plugin details.');
  }

  const checksum = normalizeChecksum(archiveChecksum);

  if (signal && signal.aborted) {
    throw new Error('Download cancelled');
  }

  // await sleep(4000); // comment out for testing
  const archResponse = await fetchArchiveResponse(archiveURL, signal);

  if (!archResponse.ok) {
    throw new Error(`Failed to download file. Status code: ${archResponse.status}`);
  }

  if (signal && signal.aborted) {
    throw new Error('Download cancelled');
  }

  const archBuffer = await readBoundedArchiveBuffer(archResponse, archiveLimits.maxDownloadBytes);

  const computedChecksum = crypto.createHash('sha256').update(archBuffer).digest('hex');
  if (computedChecksum !== checksum) {
    throw new Error('Checksum mismatch.');
  }

  if (signal && signal.aborted) {
    throw new Error('Download cancelled');
  }

  // Determine if this is a tar.gz archive or a plain file
  const isTarGz =
    archiveURL.endsWith('.tar.gz') ||
    archiveURL.endsWith('.tgz') ||
    archiveURL.endsWith('.tar') ||
    archiveURL.includes('.tar.gz?') ||
    archiveURL.includes('.tgz?') ||
    archiveURL.includes('.tar?');

  if (isTarGz) {
    // Keep tar's module graph unloaded until an archive actually needs extraction.
    const tar = await import('tar');
    if (progressCallback) {
      progressCallback({
        type: 'info',
        message: 'Extracting plugin',
      });
    }
    // Extract the archive
    let unsupportedArchiveEntry: string | undefined;
    let entryCount = 0;
    let extractedBytes = 0;

    try {
      await tar.extract({
        input: archBuffer,
        cwd: extractFolder,
        strip: tarStrip,
        filter: (entryPath, entry) => {
          if (
            'type' in entry &&
            ['Link', 'SymbolicLink', 'CharacterDevice', 'BlockDevice', 'FIFO'].includes(entry.type)
          ) {
            unsupportedArchiveEntry ??= `${entry.type} ${entryPath}`;
            return false;
          }
          return true;
        },
        onEntry: entry => {
          entryCount += 1;
          extractedBytes += entry.size ?? 0;
          if (entryCount > archiveLimits.maxEntries) {
            throw new Error(`Plugin archive exceeds entry limit of ${archiveLimits.maxEntries}`);
          }
          if (extractedBytes > archiveLimits.maxExtractedBytes) {
            throw new Error(
              `Plugin archive exceeds extraction size limit of ${archiveLimits.maxExtractedBytes}`
            );
          }
        },
      });
      if (unsupportedArchiveEntry) {
        throw new Error(`Unsupported plugin archive entry: ${unsupportedArchiveEntry}`);
      }
    } catch (error) {
      fs.rmSync(path.dirname(extractFolder), { recursive: true, force: true });
      throw error;
    }

    if (signal && signal.aborted) {
      throw new Error('Download cancelled');
    }

    if (progressCallback) {
      progressCallback({ type: 'info', message: 'Plugin extracted' });
    }
  } else {
    // Only allow safe filenames (no path traversal, no absolute paths)
    // Note: we also have an allow list of trusted domains, so this is just an extra check.
    const fileName = path.basename(archiveURL.split('?')[0]);
    if (
      fileName.includes('..') ||
      fileName.startsWith('/') ||
      fileName.startsWith('\\') ||
      fileName === '' ||
      fileName === '.' ||
      fileName === '..'
    ) {
      throw new Error('Invalid file name in archive URL');
    }
    const outPath = path.join(extractFolder, fileName);

    // Ensure the output path is within the extractFolder
    const resolvedOutPath = path.resolve(outPath);
    const resolvedExtractFolder = path.resolve(extractFolder);
    if (!resolvedOutPath.startsWith(resolvedExtractFolder + path.sep)) {
      throw new Error('Attempted path traversal in file name');
    }

    if (progressCallback) {
      progressCallback({
        type: 'info',
        message: `Saving file to ${outPath}`,
      });
    }

    fs.writeFileSync(outPath, archBuffer, { mode: 0o755 });

    if (progressCallback) {
      progressCallback({ type: 'info', message: 'File downloaded' });
    }
  }
}

const DANGEROUS_ANNOTATION_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Converts annotations input into a nested JavaScript object structure.
 * @param annotations - A record of annotations with path-style keys.
 * @returns A nested JavaScript object structure.
 */
function convertAnnotations(annotations: Record<string, string>): Record<string, any> {
  const result: Record<string, any> = Object.create(null);

  if (!annotations || typeof annotations !== 'object') {
    return result;
  }

  for (const [key, value] of Object.entries(annotations)) {
    const parts = key.split('/');
    if (parts.some(part => DANGEROUS_ANNOTATION_SEGMENTS.has(part))) {
      continue;
    }

    let current = result;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (i === parts.length - 1) {
        current[part] = value;
      } else {
        const next = Object.prototype.hasOwnProperty.call(current, part)
          ? current[part]
          : undefined;
        if (!next || typeof next !== 'object') {
          current[part] = Object.create(null);
        }
        current = current[part];
      }
    }
  }

  return result;
}

/** Resolves an extra-file path while requiring it to remain inside the selected root. */
export function resolveExtraFilePath(
  rootDirectory: string,
  relativePath: string,
  kind: 'input' | 'output'
): string {
  const normalizedPath = relativePath.replace(/[\\/]/g, path.sep);
  const root = path.resolve(rootDirectory);
  const resolved = path.resolve(root, normalizedPath);
  const relative = path.relative(root, resolved);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new Error(`Invalid extra file ${kind} path, ${relativePath}`);
  }
  return resolved;
}

/**
 * Extracts the extra-files part from the converted annotations.
 * @param annotations - A record of annotations with path-style keys.
 * @returns The extra-files part of the nested JavaScript object structure.
 */
export function getExtraFiles(
  annotations: Record<string, string>
): ArtifactHubHeadlampPkg['extraFiles'] | undefined {
  const converted = convertAnnotations(annotations);

  const extraFiles: ArtifactHubHeadlampPkg['extraFiles'] =
    converted?.headlamp?.plugin?.['extra-files'];
  if (!extraFiles) {
    return undefined;
  }

  // Validate the input and output.
  // Check if any of the extra files output.key.output's have anything dangerous.
  // For example '..' in the path and starting with / or \
  for (const file of Object.values(extraFiles)) {
    for (const value of Object.values(file.output)) {
      resolveExtraFilePath('/headlamp-extra-files', value.output, 'output');
      resolveExtraFilePath('/headlamp-extra-files', value.input, 'input');
    }
  }

  // Validate URLs. Only allow downloads from github.com/kubernetes/minikube for now.
  for (const file of Object.values(extraFiles)) {
    const underTest =
      localhostDownloadsEnabledForTesting &&
      (() => {
        try {
          return new URL(file.url).hostname === 'localhost';
        } catch {
          return false;
        }
      })();
    const validURL =
      file.url &&
      (file.url.startsWith('https://github.com/kubernetes/minikube/releases/download/') ||
        file.url.startsWith('https://github.com/crc-org/vfkit/releases/download/'));

    if (!underTest && !validURL) {
      throw new Error(`Invalid URL, ${file.url}`);
    }
  }

  return converted.headlamp.plugin['extra-files'];
}

/**
 * Fetches plugin metadata from the specified URL.
 * @param {string} URL - The URL to fetch plugin metadata from.
 * @param {function} progressCallback - A callback function for reporting progress.
 * @param {AbortSignal} signal - An optional AbortSignal for cancellation.
 * @returns {Promise<ArtifactHubHeadlampPkg>} A promise that resolves to the fetched plugin metadata.
 */
async function fetchPluginInfo(
  URL: string,
  progressCallback: null | ProgressCallback,
  signal: AbortSignal | null,
  pluginVersion: string,
  reportErrors: boolean
): Promise<ArtifactHubHeadlampPkg> {
  try {
    if (!URL.startsWith('https://artifacthub.io/packages/headlamp/')) {
      throw new Error('Invalid URL. Please provide a valid URL from ArtifactHub.');
    }

    const apiURL = URL.replace(
      'https://artifacthub.io/packages/headlamp/',
      'https://artifacthub.io/api/v1/packages/headlamp/'
    );

    if (progressCallback) {
      progressCallback({ type: 'info', message: 'Fetching Plugin Metadata' });
    }
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetchWithRetry(apiURL, {
        redirect: 'follow',
        follow: 10,
        signal,
      });
    } catch (err) {
      const tlsCode = extractTlsErrorCode(err, TLS_ERROR_CODES);
      if (tlsCode) {
        throw new Error(
          `TLS certificate verification failed (${tlsCode}). This may be due to a corporate TLS-inspecting proxy. ` +
            'Ensure the proxy root CA is trusted by your OS certificate store, or configure a custom CA bundle (settings.json: customCAPath).',
          { cause: err }
        );
      }
      throw new Error(
        `Failed to fetch plugin metadata. Please check your network connection. ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    let pkgResponse = await response.json();
    if (pluginVersion && pluginVersion !== pkgResponse.version) {
      if (
        !pkgResponse.available_versions?.some(
          (version: { version: string }) => version.version === pluginVersion
        )
      ) {
        throw new Error(
          `Plugin version ${pluginVersion} not found. Please check the plugin details.`
        );
      }
      const versionURL = `${apiURL.replace(/\/+$/, '')}/${pluginVersion}`;
      const versionResponse = await fetchWithRetry(versionURL, {
        redirect: 'follow',
        follow: 10,
        signal,
      });
      if (!versionResponse.ok) {
        throw new Error(`HTTP error! status: ${versionResponse.status}`);
      }
      pkgResponse = await versionResponse.json();
    }
    const pkg: ArtifactHubHeadlampPkg = {
      packageId: pkgResponse.package_id || '',
      name: pkgResponse.name,
      display_name: pkgResponse.display_name,
      version: pkgResponse.version,
      repository: {
        repositoryId: pkgResponse.repository?.repository_id || '',
        name: pkgResponse.repository?.name || '',
        user_alias: pkgResponse.repository?.user_alias || '',
      },
      archiveURL: pkgResponse.data['headlamp/plugin/archive-url'],
      archiveChecksum: pkgResponse.data['headlamp/plugin/archive-checksum'],
      distroCompat: pkgResponse.data['headlamp/plugin/distro-compat'],
      versionCompat: pkgResponse.data['headlamp/plugin/version-compat'],
    };

    const extraFiles = extraFileDownloadsEnabled ? getExtraFiles(pkgResponse.data) : undefined;

    if (extraFiles) {
      pkg.extraFiles = extraFiles;
      if (progressCallback) {
        progressCallback({
          type: 'info',
          message: `Found ${Object.keys(pkg.extraFiles)!.length} platform-specific extra files`,
        });
      }
    }

    return pkg;
  } catch (e) {
    if (reportErrors && progressCallback) {
      progressCallback({
        type: 'error',
        message: e instanceof Error ? e.message : String(e),
      });
    }
    throw e;
  }
}

/**
 * Checks if a given folder is a valid Headlamp plugin folder.
 * A valid plugin folder must exist, contain 'main.js' and 'package.json' files,
 * and the 'package.json' file must have 'isManagedByHeadlampPlugin' set to true.
 *
 * @param folder - The path to the folder to check.
 * @returns True if the folder is a valid Headlamp plugin folder, false otherwise.
 */
function checkValidPluginFolder(folder: string): boolean {
  if (!fs.existsSync(folder)) {
    return false;
  }
  const mainJsPath = path.join(folder, 'main.js');
  const packageJsonPath = path.join(folder, 'package.json');
  if (!fs.existsSync(mainJsPath) || !fs.existsSync(packageJsonPath)) {
    return false;
  }
  const packageJSON = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (packageJSON.isManagedByHeadlampPlugin) {
    return true;
  }
  return false;
}

/**
 * Returns the default directory where Headlamp plugins are installed.
 * If the data path exists, it is used as the base directory.
 * Otherwise, the config path is used as the base directory.
 * The 'plugins' subdirectory of the base directory is returned.
 *
 * @returns {string} The path to the default plugins directory.
 */
export function defaultPluginsDir(): string {
  return path.join(defaultAppDataDir(), 'plugins');
}

/**
 * Returns the default directory where user-installed plugins are stored.
 * If the data path exists, it is used as the base directory.
 * Otherwise, the config path is used as the base directory.
 * The 'user-plugins' subdirectory of the base directory is returned.
 *
 * @returns {string} The path to the default user-plugins directory.
 */
export function defaultUserPluginsDir(): string {
  return path.join(defaultAppDataDir(), 'user-plugins');
}

/**
 * Returns the default directory for app-managed kubeconfig files.
 * This matches the backend's platform defaults so existing managed clusters
 * remain available when the desktop app starts passing an explicit directory.
 *
 * @returns The backend-compatible kubeconfigs directory for the application.
 */
export function defaultKubeConfigsDir(): string {
  const paths = envPaths(appConfigDirName, { suffix: '' });
  const configDir = process.platform === 'darwin' ? paths.data : paths.config;
  return path.join(configDir, 'kubeconfigs');
}

/**
 * Reports whether targetPath resolves to a location strictly inside baseDir.
 *
 * Used to validate renderer-supplied path segments (e.g. a plugin folder
 * name) before they're used in filesystem operations, so a value like
 * "../../../../etc" can't escape the intended directory.
 *
 * @param baseDir - The directory targetPath is expected to stay within.
 * @param targetPath - The resolved path to check.
 * @returns {boolean} True if targetPath is a strict subpath of baseDir.
 */
export function isPathWithinDirectory(baseDir: string, targetPath: string): boolean {
  const relative = path.relative(baseDir, targetPath);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Reports whether targetPath is an existing directory.
 * Used by the open-plugin-folder handler to ensure a renderer-supplied path
 * names an actual directory before revealing it with shell.showItemInFolder.
 * @param targetPath - The path to check.
 * @returns {boolean} True if targetPath exists and is a directory.
 */
export function isExistingDirectory(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Checks if a given folder is a valid plugin bin folder.
 *
 * @param {string} folder - The path to the folder to check. Should not include /bin in the path.
 * @param source - Whether the plugin is bundled with Headlamp or user-installed.
 * @returns {boolean} True if the folder is a valid plugin bin folder, false otherwise.
 */
function validPluginBinFolder(folder: string, source: 'bundled' | 'user'): boolean {
  return (
    folder === 'headlamp_minikube' ||
    folder === 'headlamp_minikubeprerelease' ||
    (source === 'bundled' && folder === 'aks-desktop')
  );
}

/**
 * Collects bin directories from all installed plugins.
 *
 * @param pluginsDir - The directory containing plugins
 * @param source - Whether the plugin directory is bundled or user-installed
 * @returns Array of plugin bin directory paths
 */
export function getPluginBinDirectories(
  pluginsDir: string,
  source: 'bundled' | 'user' = 'user'
): string[] {
  if (!fs.existsSync(pluginsDir)) {
    return [];
  }

  const binDirs: string[] = [];

  try {
    const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    const pluginFolders = entries.filter(entry => entry.isDirectory());

    for (const pluginFolder of pluginFolders) {
      if (!validPluginBinFolder(pluginFolder.name, source)) {
        continue;
      }

      const binDir = path.join(pluginsDir, pluginFolder.name, 'bin');
      if (fs.existsSync(binDir)) {
        // Make sure binaries are executable
        if (process.platform !== 'win32') {
          try {
            const files = fs.readdirSync(binDir);
            for (const file of files) {
              const filePath = path.join(binDir, file);
              // Skip directories
              const stat = fs.statSync(filePath);
              if (stat.isDirectory()) {
                continue;
              }
              const currentMode = stat.mode & 0o777;
              if (currentMode !== 0o755) {
                console.log(`Setting executable permissions for ${filePath}`);
                fs.chmodSync(filePath, 0o755); // rwx r-x r-x
              }
            }
          } catch (err) {
            console.error(`Error setting executable permissions in ${binDir}:`, err);
          }
        }
        binDirs.push(binDir);
      }
    }
  } catch (err) {
    console.error(`Error scanning plugin directories in ${pluginsDir}:`, err);
  }

  return binDirs;
}

/**
 * Adds directories to the PATH environment variable
 *
 * @param dirs - Directories to add to PATH
 * @param description - Description for logging (e.g., "plugin", "bundled plugin")
 */
export function addToPath(dirs: string[], description: string): void {
  if (dirs.length === 0) return;

  const pathSeparator = process.platform === 'win32' ? ';' : ':';
  const existingPath = process.env.PATH || '';
  process.env.PATH = [...dirs, existingPath].join(pathSeparator);
  const message = `Added ${dirs.length} ${description} bin directories to PATH`;
  console.info(message);
}
