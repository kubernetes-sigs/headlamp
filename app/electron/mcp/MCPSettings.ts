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

import type { ClientConfig } from '@langchain/mcp-adapters';
import { type BrowserWindow, dialog } from 'electron';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { loadSettings, saveSettings } from '../settings';
import { mcpDebugLog } from './debug';

export interface MCPSettings {
  /**
   * Whether MCP is enabled or not
   */
  enabled: boolean;
  /**
   * List of MCP servers
   */
  servers: MCPServer[];
  /**
   * Set once the one-time legacy permissions migration has run for this settings file.
   * After this is set, servers found without a `permissions` field are treated as
   * unapproved (rather than auto-approved), since they were added after the permissions
   * center existed.
   */
  permissionsMigrated?: boolean;
}

export interface MCPServerRestartPolicy {
  enabled: boolean;
  maxAttempts: number;
  delayMs: number;
}

export interface MCPServerPermissions {
  command: string;
  args: string[];
  envKeys: string[];
  clusterDependent: boolean;
  restart: MCPServerRestartPolicy;
  approvedAt?: string;
}

export interface MCPServerPermissionView extends MCPServerPermissions {
  serverName: string;
  enabled: boolean;
  approved: boolean;
  recentToolUsage: Array<{
    toolName: string;
    lastUsed?: string;
    usageCount: number;
  }>;
}

export interface MCPServer {
  /**
   * Server name
   */
  name: string;
  /**
   * Command to run the MCP tool
   */
  command: string;
  /**
   * Arguments for the MCP tool command
   */
  args: string[];
  /**
   * Whether the MCP server is enabled or not
   */
  enabled: boolean;
  /**
   * Environment variables to explicitly pass to the MCP tool command
   */
  env?: Record<string, string>;
  /**
   * Last user-approved effective permissions for this server.
   */
  permissions?: MCPServerPermissions;
}

// The MCP SDK supplies its platform-specific baseline; only pass explicit string overrides.
function sanitizeServerEnv(serverEnv: unknown): Record<string, string> | undefined {
  if (serverEnv === undefined) {
    return undefined;
  }

  if (serverEnv === null || typeof serverEnv !== 'object' || Array.isArray(serverEnv)) {
    console.error('Ignoring invalid MCP server environment: expected an object.');
    return undefined;
  }

  const entries = Object.entries(serverEnv);
  const stringEntries = entries.filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  );
  if (stringEntries.length !== entries.length) {
    console.error('Ignoring non-string MCP server environment values.');
  }
  // Windows names are case-insensitive; avoid duplicate PATH/Path keys in the SDK merge.
  return Object.fromEntries(
    stringEntries.map(([key, value]) => [
      process.platform === 'win32' ? key.toUpperCase() : key,
      value,
    ])
  );
}

const DEFAULT_RESTART_POLICY: MCPServerRestartPolicy = {
  enabled: true,
  maxAttempts: 3,
  delayMs: 2000,
};

/**
 * Load MCP server configuration from settings
 *
 * @param settingsPath - path to settings file
 * @returns MCP settings or null if not found
 */
export function loadMCPSettings(settingsPath: string): MCPSettings | null {
  const settings = loadSettings(settingsPath);
  if (!settings || typeof settings !== 'object') {
    return null;
  }

  const mcp = (settings as any).mcp;
  if (!mcp) {
    markMissingMCPSectionMigrated(settingsPath, settings);
    return null;
  }

  return migrateLegacyMCPServerPermissions(settingsPath, settings, mcp as MCPSettings);
}

/**
 * loadSettings() returns an empty object both for a missing file and for one that fails to
 * parse. Only the former (or a valid JSON file) is safe to write back without clobbering
 * a file the user may be in the middle of editing.
 */
function isSafeToPersist(settingsPath: string): boolean {
  try {
    JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}

/**
 * Records that the legacy migration is already behind us when settings.json has no `mcp`
 * section yet. Otherwise a server added later by hand-editing the file would look like a
 * pre-existing legacy one and be auto-approved on the next load.
 */
function markMissingMCPSectionMigrated(settingsPath: string, settings: Record<string, any>) {
  if (Object.keys(settings).length === 0 && !isSafeToPersist(settingsPath)) {
    return;
  }

  settings.mcp = { enabled: false, servers: [], permissionsMigrated: true };
  saveSettings(settingsPath, settings);
}

/**
 * One-time migration for settings.json files written before the MCP permissions center
 * existed. Servers configured back then have no `permissions` field, and
 * hasApprovedMCPServerPermissions() treats a missing field as "not approved", which would
 * silently skip every previously working server after upgrading.
 *
 * This only auto-approves permissionless servers the *first* time it runs for a given
 * settings file (tracked via the persisted `permissionsMigrated` marker). Without that
 * marker, a server added later by directly editing settings.json (a supported workflow)
 * would also have no `permissions` field, and would otherwise be silently auto-approved
 * and started on every load, bypassing the unapproved-permission block and the
 * confirmation dialog. Once migrated, permissionless servers are left unapproved so they
 * go through the normal approval flow.
 *
 * @param settingsPath - path to settings file
 * @param settings - the raw settings object as loaded from disk
 * @param mcpSettings - the mcp settings parsed from `settings`
 *
 * @returns mcpSettings, with legacy servers migrated to have approved permissions
 */
function migrateLegacyMCPServerPermissions(
  settingsPath: string,
  settings: Record<string, any>,
  mcpSettings: MCPSettings
): MCPSettings {
  if (mcpSettings.permissionsMigrated) {
    return mcpSettings;
  }

  const servers = (mcpSettings.servers || []).map(server => {
    if (server.permissions) {
      return server;
    }
    return {
      ...server,
      permissions: {
        ...getMCPServerPermissions(server),
        approvedAt: new Date().toISOString(),
      },
    };
  });

  const migratedSettings: MCPSettings = {
    ...mcpSettings,
    servers,
    permissionsMigrated: true,
  };
  settings.mcp = migratedSettings;
  saveSettings(settingsPath, settings);

  // Persist the marker even when no server needed migrating (e.g. an empty server list),
  // so a server added afterwards isn't mistaken for a pre-existing legacy one.
  return migratedSettings;
}

/**
 * Save MCP server configuration to settings
 *
 * @param settingsPath - path to settings file
 * @param mcpSettings - MCP settings to save
 */
export function saveMCPSettings(settingsPath: string, mcpSettings: MCPSettings): void {
  const settings = loadSettings(settingsPath);
  settings.mcp = withApprovedMCPPermissions(mcpSettings);
  saveSettings(settingsPath, settings);
}

function usesCurrentCluster(args?: string[] | null): boolean {
  return (args || []).some(arg => arg.includes('HEADLAMP_CURRENT_CLUSTER'));
}

function sortedEnvKeys(env?: Record<string, string>): string[] {
  return Object.keys(env || {}).sort();
}

export function getMCPServerPermissions(server: MCPServer): MCPServerPermissions {
  return {
    command: server.command,
    args: [...(server.args || [])],
    envKeys: sortedEnvKeys(sanitizeServerEnv(server.env)),
    clusterDependent: usesCurrentCluster(server.args),
    restart: { ...DEFAULT_RESTART_POLICY },
  };
}

function permissionArraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function permissionArrayIncludes(approved: string[], effective: string[]): boolean {
  return effective.every(value => approved.includes(value));
}

function restartPermissionIncludes(
  approved?: MCPServerRestartPolicy,
  effective?: MCPServerRestartPolicy
): boolean {
  if (!approved || !effective) {
    return false;
  }

  if (!effective.enabled) {
    return true;
  }

  return (
    approved.enabled === effective.enabled &&
    approved.maxAttempts >= effective.maxAttempts &&
    approved.delayMs <= effective.delayMs
  );
}

export function hasApprovedMCPServerPermissions(server: MCPServer): boolean {
  if (!server.permissions) {
    return false;
  }

  const effective = getMCPServerPermissions(server);
  return (
    server.permissions.command === effective.command &&
    permissionArraysEqual(server.permissions.args || [], effective.args) &&
    permissionArrayIncludes(server.permissions.envKeys || [], effective.envKeys) &&
    (!effective.clusterDependent ||
      server.permissions.clusterDependent === effective.clusterDependent) &&
    restartPermissionIncludes(server.permissions.restart, effective.restart)
  );
}

function permissionSnapshotsEqual(
  left: MCPServerPermissions,
  right: MCPServerPermissions
): boolean {
  return (
    left.command === right.command &&
    permissionArraysEqual(left.args || [], right.args || []) &&
    permissionArraysEqual(left.envKeys || [], right.envKeys || []) &&
    left.clusterDependent === right.clusterDependent &&
    restartPermissionIncludes(left.restart, right.restart) &&
    restartPermissionIncludes(right.restart, left.restart)
  );
}

export function withApprovedMCPPermissions(mcpSettings: MCPSettings): MCPSettings {
  return {
    ...mcpSettings,
    // Every approved save marks the file as past the legacy migration, so a server added
    // by hand-editing settings.json afterwards isn't mistaken for a pre-existing one.
    permissionsMigrated: true,
    servers: (mcpSettings.servers || []).map(server => {
      const effective = getMCPServerPermissions(server);
      const previous = server.permissions;

      // Preserve the original approval timestamp when the effective permissions
      // for this server haven't actually changed, so unrelated saves (e.g. editing
      // another server) don't reset it or mask when it was really approved.
      const approvedAt =
        previous?.approvedAt && permissionSnapshotsEqual(previous, effective)
          ? previous.approvedAt
          : new Date().toISOString();

      return {
        ...server,
        permissions: {
          ...effective,
          approvedAt,
        },
      };
    }),
  };
}

/**
 * Expand environment variables and resolve paths in arguments.
 *
 * @param args - The array of argument strings to expand.
 * @param currentCluster - The current cluster name to replace HEADLAMP_CURRENT_CLUSTER.
 * @param cluster - The specific cluster name to replace HEADLAMP_CURRENT_CLUSTER, if provided.
 *
 * @returns The array of expanded argument strings.
 */
export function expandEnvAndResolvePaths(args: string[], cluster: string | null = null): string[] {
  return args.map(arg => {
    // Replace Windows environment variables like %USERPROFILE%
    let expandedArg = arg;

    // Handle HEADLAMP_CURRENT_CLUSTER placeholder
    if (expandedArg.includes('HEADLAMP_CURRENT_CLUSTER')) {
      expandedArg = expandedArg.replace(/HEADLAMP_CURRENT_CLUSTER/g, cluster || '');
    }

    // Handle %USERPROFILE%
    if (expandedArg.includes('%USERPROFILE%')) {
      expandedArg = expandedArg.replace(/%USERPROFILE%/g, os.homedir());
    }

    // Handle other common Windows environment variables
    if (expandedArg.includes('%APPDATA%')) {
      expandedArg = expandedArg.replace(/%APPDATA%/g, process.env.APPDATA || '');
    }

    if (expandedArg.includes('%LOCALAPPDATA%')) {
      expandedArg = expandedArg.replace(/%LOCALAPPDATA%/g, process.env.LOCALAPPDATA || '');
    }

    // Convert Windows backslashes to forward slashes for Docker
    if (process.platform === 'win32' && expandedArg.includes('\\')) {
      expandedArg = expandedArg.replace(/\\/g, '/');
    }

    // Handle Docker volume mount format and ensure proper Windows path format
    if (expandedArg.includes('type=bind,src=')) {
      const match = expandedArg.match(/type=bind,src=(.+?),dst=(.+)/);
      if (match) {
        let srcPath = match[1];
        const dstPath = match[2];

        // Resolve the source path
        if (process.platform === 'win32') {
          srcPath = path.resolve(srcPath);
          // For Docker on Windows, we might need to convert C:\ to /c/ format
          if (srcPath.match(/^[A-Za-z]:/)) {
            srcPath = '/' + srcPath.charAt(0).toLowerCase() + srcPath.slice(2).replace(/\\/g, '/');
          }
        }

        expandedArg = `type=bind,src=${srcPath},dst=${dstPath}`;
      }
    }

    return expandedArg;
  });
}

/**
 * Make mpcServers from settings for the mpcServers arg of MultiServerMCPClient.
 *
 * @param settingsPath - path to settings file
 * @param clusters - list of current clusters
 *
 * @returns Record of MCP servers
 */
export function makeMcpServersFromSettings(
  settingsPath: string,
  clusters: string[]
): ClientConfig['mcpServers'] {
  const mcpServers: ClientConfig['mcpServers'] = {};

  const mcpSettings = loadMCPSettings(settingsPath);
  if (
    !mcpSettings ||
    !mcpSettings.enabled ||
    !mcpSettings.servers ||
    mcpSettings.servers.length === 0
  ) {
    return mcpServers;
  }

  for (const server of mcpSettings.servers) {
    if (!server.enabled || !server.name || !server.command) {
      continue;
    }

    if (!hasApprovedMCPServerPermissions(server)) {
      console.warn(`Skipping MCP server "${server.name}" because its permissions are not approved`);
      continue;
    }

    const expandedArgs = expandEnvAndResolvePaths(server.args || [], clusters[0] || null);

    mcpDebugLog('Expanded args for MCP server:', {
      serverName: server.name,
      expandedArgs,
    });

    mcpServers[server.name] = {
      transport: 'stdio',
      command: server.command,
      args: expandedArgs,
      env: sanitizeServerEnv(server.env),
      restart: { ...DEFAULT_RESTART_POLICY },
    };
  }

  return mcpServers;
}

/**
 * settingsChanges returns a list of human-readable descriptions of changes
 * between the current MCP settings and next MCP settings.
 *
 * @param currentSettings - The current MCP settings, or null if none exist.
 * @param nextSettings - The next MCP settings to compare against.
 *
 * @returns An array of strings describing the changes.
 */
export function settingsChanges(
  currentSettings: MCPSettings | null,
  nextSettings: MCPSettings | null
): string[] {
  const changes: string[] = [];

  // Check if MCP is being enabled/disabled
  const currentEnabled = currentSettings?.enabled ?? false;
  const nextEnabled = nextSettings?.enabled ?? false;

  if (currentEnabled !== nextEnabled) {
    changes.push(`• MCP will be ${nextEnabled ? 'ENABLED' : 'DISABLED'}`);
  }

  // Get current and next server lists
  const currentServers = currentSettings?.servers ?? [];
  const nextServers = nextSettings?.servers ?? [];

  // Check for added servers
  const currentServerNames = new Set(currentServers.map(s => s.name));
  const nextServerNames = new Set(nextServers.map(s => s.name));

  for (const server of nextServers) {
    if (!currentServerNames.has(server.name)) {
      changes.push(`• ADD server: "${server.name}" (${server.command})`);
    }
  }

  // Check for removed servers
  for (const server of currentServers) {
    if (!nextServerNames.has(server.name)) {
      changes.push(`• REMOVE server: "${server.name}"`);
    }
  }

  // Check for modified servers
  for (const nextServer of nextServers) {
    const currentServer = currentServers.find(s => s.name === nextServer.name);
    if (currentServer) {
      const serverChanges: string[] = [];

      // Check enabled status
      if (currentServer.enabled !== nextServer.enabled) {
        serverChanges.push(`${nextServer.enabled ? 'enable' : 'disable'}`);
      }

      // Check command
      if (currentServer.command !== nextServer.command) {
        serverChanges.push(`change command: "${currentServer.command}" → "${nextServer.command}"`);
      }

      // Check arguments
      const currentArgs = JSON.stringify(currentServer.args || []);
      const nextArgs = JSON.stringify(nextServer.args || []);
      if (currentArgs !== nextArgs) {
        serverChanges.push(`change arguments: ${currentArgs} → ${nextArgs}`);
      }

      // Check environment variables
      const currentEnv = JSON.stringify(currentServer.env || {});
      const nextEnv = JSON.stringify(nextServer.env || {});
      if (currentEnv !== nextEnv) {
        serverChanges.push(`change environment variables`);
      }

      // Evaluate the next server against the saved approval with the same subset-aware
      // helper used at load time, so narrowing (e.g. removing an env key) isn't flagged.
      const needsApproval =
        !currentServer.permissions ||
        !hasApprovedMCPServerPermissions({
          ...nextServer,
          permissions: currentServer.permissions,
        });
      if (needsApproval) {
        serverChanges.push(`request permission approval`);
      }

      if (serverChanges.length > 0) {
        changes.push(`• MODIFY server "${nextServer.name}": ${serverChanges.join(', ')}`);
      }
    }
  }

  return changes;
}

export function mcpPermissionsCenter(
  mcpSettings: MCPSettings | null,
  toolsConfig: Record<
    string,
    Record<string, { enabled?: boolean; lastUsed?: Date | string; usageCount?: number }>
  > = {}
): MCPServerPermissionView[] {
  function normalizeLastUsed(lastUsed?: Date | string): string | undefined {
    if (!lastUsed) {
      return undefined;
    }

    const date = new Date(lastUsed);
    if (Number.isNaN(date.getTime())) {
      return undefined;
    }

    return date.toISOString();
  }

  return (mcpSettings?.servers || []).map(server => {
    const permissions = getMCPServerPermissions(server);
    const toolUsage = toolsConfig[server.name] || {};

    return {
      serverName: server.name,
      enabled: server.enabled,
      approved: hasApprovedMCPServerPermissions(server),
      ...permissions,
      approvedAt: server.permissions?.approvedAt,
      recentToolUsage: Object.entries(toolUsage)
        .filter(([, state]) => state.lastUsed || state.usageCount)
        .map(([toolName, state]) => ({
          toolName,
          lastUsed: normalizeLastUsed(state.lastUsed),
          usageCount: state.usageCount || 0,
        }))
        .sort((left, right) => {
          const leftTime = left.lastUsed ? new Date(left.lastUsed).getTime() : 0;
          const rightTime = right.lastUsed ? new Date(right.lastUsed).getTime() : 0;
          return rightTime - leftTime;
        }),
    };
  });
}

function permissionSummary(mcpSettings: MCPSettings | null): string[] {
  return mcpPermissionsCenter(mcpSettings).map(server => {
    const argsText = server.args.length > 0 ? server.args.join(' ') : 'none';
    const envText = server.envKeys.length > 0 ? server.envKeys.join(', ') : 'none';
    const clusterText = server.clusterDependent ? 'yes' : 'no';
    const approvalText = server.approved ? 'approved' : 'needs approval';
    return `• ${server.serverName}: command "${server.command}", args: ${argsText}, env: ${envText}, cluster-dependent: ${clusterText}, restart: ${server.restart.maxAttempts} attempt(s) after ${server.restart.delayMs}ms, ${approvalText}`;
  });
}

/**
 * Shows a dialog asking user for confirmation if MCP settings changes are ok.
 *
 * Displays a summary of changes between currentSettings and nextSettings.
 *
 * @param mainWindow - The main BrowserWindow to parent the dialog.
 * @param currentSettings - Current MCP settings, or null if none exists.
 * @param nextSettings - New MCP settings to be applied.
 *
 * @returns Promise resolving to true if user approves changes, false if cancelled.
 */
export async function showSettingsChangeDialog(
  mainWindow: BrowserWindow,
  currentSettings: MCPSettings | null,
  nextSettings: MCPSettings
): Promise<boolean> {
  const changes = settingsChanges(currentSettings, nextSettings);
  const permissions = permissionSummary(nextSettings);
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['Apply Changes', 'Cancel'],
    defaultId: 1,
    title: 'MCP Settings Changes',
    message: 'The application wants to update the MCP settings.',
    detail:
      changes.length > 0
        ? `The following changes will be applied:\n\n${changes.join(
            '\n'
          )}\n\nEffective permissions:\n\n${permissions.join(
            '\n'
          )}\n\nDo you want to apply these changes?`
        : `No changes detected in the MCP settings.\n\nEffective permissions:\n\n${permissions.join(
            '\n'
          )}\n\nDo you want to proceed anyway?`,
  });
  return result.response === 0; // 0 is "Apply Changes"
}

/**
 * Check if any server in the settings uses HEADLAMP_CURRENT_CLUSTER placeholder.
 * This determines whether the MCP client needs to be restarted on cluster changes.
 *
 * @param settingsPath - path to settings file
 *
 * @returns True if any enabled server has HEADLAMP_CURRENT_CLUSTER in its arguments
 */
export function hasClusterDependentServers(settingsPath: string): boolean {
  return (
    loadMCPSettings(settingsPath)?.servers.some(
      server =>
        server.enabled &&
        server.args &&
        server.args.some(arg => arg.includes('HEADLAMP_CURRENT_CLUSTER'))
    ) || false
  );
}
