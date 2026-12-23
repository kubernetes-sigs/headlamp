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

import { contextBridge, ipcRenderer } from 'electron';
import type { LegalDocumentResult, LegalDocumentSummary } from './legal-documents';
import type { ClusterProxyTarget, StartProxyResult } from './proxies';

// GitHub OAuth channels mirror githubOAuth.ts; the sandboxed preload bundle must
// not import that main-process module.
const GITHUB_OAUTH_START = 'github-oauth-start';
const GITHUB_OAUTH_REFRESH = 'github-oauth-refresh';

// MCP is enabled by default. Set HEADLAMP_MCP_ENABLE=false to disable it.
const ENABLE_MCP = process.env.HEADLAMP_MCP_ENABLE !== 'false';

/** GitHub OAuth result delivered by the main process. */
interface GitHubOAuthResult {
  success: boolean;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  error?: string;
}

// Keeps the mapping between a caller-provided listener and the wrapped one we
// actually register with ipcRenderer, so removeListener can still unsubscribe
// the listener when callers pass the original function reference.
// Using a WeakMap so the mapping itself doesn't retain listeners; note this
// doesn't avoid leaks on its own - ipcRenderer holds a strong reference to
// the wrapped listener (which closes over the original) until the caller
// unsubscribes via the returned function or removeListener.
const wrappedListeners = new WeakMap<
  (...args: unknown[]) => void,
  { channel: string; wrapped: (event: unknown, ...args: unknown[]) => void }
>();

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('desktopApi', {
  oidcLogout: (cluster: string) => ipcRenderer.invoke('oidc-logout', cluster),
  isDevelopment: Boolean(process.env.ELECTRON_DEV),
  getDevelopmentPluginsEnabled: () => ipcRenderer.invoke('get-development-plugins'),
  /** Starts a proxy only when the caller supplies its scoped plugin capability. */
  startClusterProxy: (
    target: ClusterProxyTarget,
    capabilitySecret: string
  ): Promise<StartProxyResult> =>
    ipcRenderer.invoke('start-cluster-proxy', { ...target, capabilitySecret }),
  send: (channel: string, data: unknown) => {
    // allowed channels
    const validChannels = [
      'setMenu',
      'locale',
      'appConfig',
      'pluginsLoaded',
      'run-command',
      'plugin-manager',
      'request-backend-token',
      'request-plugin-permission-secrets',
      'open-plugin-folder',
      'request-backend-port',
      'request-tray-icon',
      'set-tray-icon',
      'request-development-plugins',
      'set-development-plugins',
      'cluster-changed',
      'route-changed',
    ];
    if (validChannels.includes(channel)) {
      ipcRenderer.send(channel, data);
    }
  },
  receive: (channel: string, func: (...args: unknown[]) => void) => {
    const validChannels = [
      'currentMenu',
      'setMenu',
      'locale',
      'appConfig',
      'command-stdout',
      'command-stderr',
      'command-exit',
      'plugin-manager',
      'backend-token',
      'plugin-permission-secrets',
      'open-about-dialog',
      'backend-port',
      'backend-unavailable',
      'tray-icon',
      'development-plugins',
    ];
    if (validChannels.includes(channel)) {
      // Deliberately strip event as it includes `sender`
      const wrapped = (event: unknown, ...args: unknown[]) => func(...args);
      ipcRenderer.on(channel, wrapped);
      wrappedListeners.set(func, { channel, wrapped });
      // Also return an unsubscribe function for new callers; older callers
      // that prefer `removeListener(channel, originalFunc)` keep working too.
      return () => {
        ipcRenderer.removeListener(channel, wrapped);
        wrappedListeners.delete(func);
      };
    }
  },

  removeListener: (channel: string, func: (...args: unknown[]) => void) => {
    const entry = wrappedListeners.get(func);
    if (entry && entry.channel === channel) {
      ipcRenderer.removeListener(channel, entry.wrapped);
      wrappedListeners.delete(func);
      return;
    }
    // Fallback for listeners registered without going through `receive`.
    ipcRenderer.removeListener(channel, func);
  },

  // @todo: move these to the send receive pattern above, restricted to ai-assistant only.
  // MCP client APIs, only exposed when MCP is enabled.
  ...(ENABLE_MCP
    ? {
        mcp: {
          executeTool: (toolName: string, args: Record<string, any>, toolCallId?: string) =>
            ipcRenderer.invoke('mcp-execute-tool', { toolName, args, toolCallId }),
          getStatus: () => ipcRenderer.invoke('mcp-get-status'),
          resetClient: () => ipcRenderer.invoke('mcp-reset-client'),
          getConfig: () => ipcRenderer.invoke('mcp-get-config'),
          updateConfig: (config: any) => ipcRenderer.invoke('mcp-update-config', config),
          getToolsConfig: () => ipcRenderer.invoke('mcp-get-tools-config'),
          updateToolsConfig: (config: any) => ipcRenderer.invoke('mcp-update-tools-config', config),
          setToolEnabled: (serverName: string, toolName: string, enabled: boolean) =>
            ipcRenderer.invoke('mcp-set-tool-enabled', { serverName, toolName, enabled }),
          getToolStats: (serverName: string, toolName: string) =>
            ipcRenderer.invoke('mcp-get-tool-stats', { serverName, toolName }),
          clusterChange: (cluster: string | null) =>
            ipcRenderer.invoke('mcp-cluster-change', { cluster }),
        },
      }
    : {}),

  /** Secure storage operations exposed to the trusted renderer. */
  secureStorage: {
    /**
     * Registers plugin namespaces for the current page load.
     *
     * @param namespaces - Plugin package names requesting storage.
     * @returns Opaque capabilities keyed by plugin namespace.
     */
    register: (namespaces: string[]): Promise<Record<string, string>> =>
      ipcRenderer.invoke('secure-storage-register', namespaces),
    /**
     * Saves an encrypted value for a plugin capability.
     *
     * @param capability - The plugin's opaque capability.
     * @param key - The plugin-local storage key.
     * @param value - The plaintext value to encrypt.
     * @returns The operation result.
     */
    save: (capability: string, key: string, value: string) =>
      ipcRenderer.invoke('secure-storage-save', capability, key, value),
    /**
     * Loads a decrypted value for a plugin capability.
     *
     * @param capability - The plugin's opaque capability.
     * @param key - The plugin-local storage key.
     * @returns The operation result and loaded value.
     */
    load: (capability: string, key: string) =>
      ipcRenderer.invoke('secure-storage-load', capability, key),
    /**
     * Deletes a value for a plugin capability.
     *
     * @param capability - The plugin's opaque capability.
     * @param key - The plugin-local storage key.
     * @returns The operation result.
     */
    delete: (capability: string, key: string) =>
      ipcRenderer.invoke('secure-storage-delete', capability, key),
  },

  commandCapabilities: {
    register: (registrations: unknown[]) =>
      ipcRenderer.invoke('register-plugin-command-capabilities', registrations),
  },

  // Notify cluster change (for MCP server restart)
  notifyClusterChange: (cluster: string | null) => {
    ipcRenderer.send('cluster-changed', cluster);
  },

  registerCluster: (
    provider: string,
    options: unknown,
    capabilitySecret?: string
  ): Promise<{ success: boolean; message: string }> =>
    ipcRenderer.invoke('register-cluster', {
      provider,
      options,
      capabilitySecret,
    }),

  platform: process.platform,

  /**
   * GitHub OAuth requests authorized by a plugin command capability with the
   * product's githubOAuth grant. Results return only to the requesting call;
   * there is deliberately no token event subscription.
   */
  githubOAuth: {
    /**
     * Opens the browser and resolves when that sign-in completes, fails, or is cancelled.
     *
     * @param capability - Opaque command capability granted GitHub OAuth.
     * @returns The token set or a sanitized failure.
     */
    start: (capability: string): Promise<GitHubOAuthResult> =>
      ipcRenderer.invoke(GITHUB_OAUTH_START, capability),
    /**
     * Exchanges a refresh token for a new expiring token set.
     *
     * @param capability - Opaque command capability granted GitHub OAuth.
     * @param refreshToken - Current GitHub refresh token.
     * @returns The new token set or a sanitized failure.
     */
    refresh: (capability: string, refreshToken: string): Promise<GitHubOAuthResult> =>
      ipcRenderer.invoke(GITHUB_OAUTH_REFRESH, { capability, refreshToken }),
  },

  /** @returns Legal documents declared by the packaged application manifest. */
  getLegalDocuments: (): Promise<LegalDocumentSummary[]> =>
    ipcRenderer.invoke('get-legal-documents'),
  /**
   * Reads a packaged legal document.
   *
   * @param id - Stable identifier returned by `getLegalDocuments`.
   * @returns Document content or a stable failure result.
   */
  getLegalDocument: (id: string): Promise<LegalDocumentResult> =>
    ipcRenderer.invoke('get-legal-document', id),
});
