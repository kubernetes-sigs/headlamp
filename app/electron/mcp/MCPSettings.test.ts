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

import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { loadSettings, saveSettings } from '../settings';
import { expandEnvAndResolvePaths, loadMCPSettings, saveMCPSettings } from './MCPSettings';
import * as MCP from './MCPSettings';

rstest.mock('electron', () => ({
  app: {
    getPath: testRunner.fn().mockReturnValue('/tmp'),
  },
  dialog: {
    showMessageBox: testRunner.fn(),
  },
}));

rstest.mock('../settings', () => ({
  loadSettings: testRunner.fn(),
  saveSettings: testRunner.fn(),
}));

beforeEach(() => {
  testRunner.resetAllMocks();
});

describe('MCPSettings', () => {
  it('loadMCPSettings returns mcp settings when present', () => {
    const expected = {
      enabled: true,
      servers: [{ name: 's1', command: 'cmd', args: ['-v'], enabled: true }],
    };
    (loadSettings as TestMock).mockReturnValue({ mcp: expected });

    const result = loadMCPSettings('/path/to/settings.json');

    expect(loadSettings).toHaveBeenCalledWith('/path/to/settings.json');
    expect(result).toEqual(expected);
  });

  it('loadMCPSettings returns null when no mcp settings', () => {
    (loadSettings as TestMock).mockReturnValue({ other: 123 });

    const result = loadMCPSettings('/settings');

    expect(loadSettings).toHaveBeenCalledWith('/settings');
    expect(result).toBeNull();
  });

  it('saveMCPSettings sets mcp on loaded settings and calls saveSettings', () => {
    const existing = { someKey: 'value' };
    (loadSettings as TestMock).mockReturnValue(existing);

    const newMCP = {
      enabled: false,
      servers: [{ name: 's', command: 'c', args: [], enabled: false }],
    };

    saveMCPSettings('/cfg', newMCP);

    expect(loadSettings).toHaveBeenCalledWith('/cfg');
    expect((existing as any).mcp).toBe(newMCP);
    expect(saveSettings).toHaveBeenCalledWith('/cfg', existing);
  });
});

describe('expandEnvAndResolvePaths', () => {
  beforeEach(() => {
    // Ensure predictable environment vars
    process.env.APPDATA = process.env.APPDATA || '';
    process.env.LOCALAPPDATA = process.env.LOCALAPPDATA || '';
  });

  it('replaces HEADLAMP_CURRENT_CLUSTER with cluster', () => {
    const result = expandEnvAndResolvePaths(['connect HEADLAMP_CURRENT_CLUSTER'], 'my-current');
    expect(result).toEqual(['connect my-current']);
  });

  it('replaces %APPDATA% and %LOCALAPPDATA% with environment values', () => {
    process.env.APPDATA = '/some/appdata';
    process.env.LOCALAPPDATA = '/some/localappdata';

    const result = expandEnvAndResolvePaths(['%APPDATA%/file', '%LOCALAPPDATA%\\other']);

    if (process.platform === 'win32') {
      expect(result).toEqual(['/some/appdata/file', '/some/localappdata/other']);
    } else {
      // on non-windows we expect backslashes to be preserved here
      expect(result).toEqual(['/some/appdata/file', '/some/localappdata\\other']);
    }
  });

  it('converts backslashes to forward slashes on win32', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const result = expandEnvAndResolvePaths(['C:\\path\\to\\file', 'nochange/needed']);
      expect(result).toEqual(['C:/path/to/file', 'nochange/needed']);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('handles docker bind src path conversion on Windows', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const arg = 'type=bind,src=C:\\path\\to\\dir,dst=/data';
      const result = expandEnvAndResolvePaths([arg]);
      // allow a possible current-working-directory prefix (seen on some environments),
      // but ensure the drive letter path was converted to /c/path/to/dir or kept as C:/path/to/dir
      expect(result[0]).toMatch(
        /type=bind,src=(?:.*(?:\/c\/path\/to\/dir|\/[A-Za-z]:\/path\/to\/dir)),dst=\/data/
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('does not alter docker bind src path on non-Windows', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      const arg = 'type=bind,src=/home/user/dir,dst=/data';
      const result = expandEnvAndResolvePaths([arg]);
      expect(result).toEqual([arg]);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });
});

describe('MultiServerMCPClient', () => {
  beforeEach(() => {
    testRunner.stubEnv('HEADLAMP_MCP_DEBUG', undefined);
    testRunner.resetAllMocks();
  });

  afterEach(() => {
    testRunner.restoreAllMocks();
    testRunner.unstubAllEnvs();
  });

  it('returns empty when no mcp settings', () => {
    testRunner.spyOn(MCP, 'loadMCPSettings').mockReturnValue(null);

    const result = MCP.makeMcpServersFromSettings('/cfg', ['cluster1']);

    // Cannot reliably assert the internal call to loadMCPSettings when both functions
    // are in the same module (testRunner.spyOn does not intercept internal local references),
    // so only assert the returned result.
    expect(result).toEqual({});
  });

  it('returns empty when mcp is disabled or has no servers', () => {
    testRunner.spyOn(MCP, 'loadMCPSettings').mockReturnValue({ enabled: false, servers: [] });
    expect(MCP.makeMcpServersFromSettings('/cfg', ['c'])).toEqual({});

    testRunner.spyOn(MCP, 'loadMCPSettings').mockReturnValue({ enabled: true, servers: [] });
    expect(MCP.makeMcpServersFromSettings('/cfg', ['c'])).toEqual({});
  });

  it('filters out disabled or invalid servers and builds server entries', () => {
    const mcpSettings = {
      enabled: true,
      servers: [
        {
          name: 'valid',
          command: 'cmd',
          args: ['arg1'],
          enabled: true,
          env: { MCP_VAR: 'mcp' },
        },
        {
          name: 'disabled',
          command: 'cmd',
          args: [],
          enabled: false,
        },
        {
          // missing command
          name: 'nocmd',
          command: '',
          args: [],
          enabled: true,
        },
        {
          // missing name
          name: '',
          command: 'cmd',
          args: [],
          enabled: true,
        },
      ],
    };

    (loadSettings as TestMock).mockReturnValue({ mcp: mcpSettings });

    const result = MCP.makeMcpServersFromSettings('/cfg', ['clusterA']);

    expect(result).toHaveProperty('valid');
    expect(Object.keys(result)).toEqual(['valid']);

    const entry = result['valid'] as any;
    expect(entry.transport).toBe('stdio');
    expect(entry.command).toBe('cmd');
    expect(entry.args).toEqual(['arg1']);
    // the explicit server env is passed through as-is; the MCP SDK's
    // StdioClientTransport merges its own per-platform baseline env
    // underneath it, so we don't duplicate that allowlist here.
    expect(entry.env).toEqual({ MCP_VAR: 'mcp' });
    // restart settings
    expect(entry.restart).toBeDefined();
    expect(entry.restart.enabled).toBe(true);
    expect(entry.restart.maxAttempts).toBe(3);
    expect(entry.restart.delayMs).toBe(2000);
  });

  it('passes undefined env when no explicit server env is configured', () => {
    const mcpSettings = {
      enabled: true,
      servers: [
        {
          name: 'valid',
          command: 'cmd',
          args: [],
          enabled: true,
        },
      ],
    };

    (loadSettings as TestMock).mockReturnValue({ mcp: mcpSettings });

    const result = MCP.makeMcpServersFromSettings('/cfg', ['clusterA']);

    const entry = result['valid'] as any;
    expect(entry.env).toBeUndefined();
  });

  it('keeps explicit string overrides without inheriting unrelated parent variables', () => {
    testRunner.stubEnv('HEADLAMP_MCP_TEST_SECRET', 'parent-only');
    testRunner.stubEnv('HEADLAMP_MCP_TEST_OVERRIDE', 'parent-value');
    (loadSettings as TestMock).mockReturnValue({
      mcp: {
        enabled: true,
        servers: [
          {
            name: 'valid',
            command: 'cmd',
            args: [],
            enabled: true,
            env: { HEADLAMP_MCP_TEST_OVERRIDE: 'explicit-value', EMPTY: '' },
          },
        ],
      },
    });

    const entry = MCP.makeMcpServersFromSettings('/cfg', [])['valid'];
    expect(entry).toHaveProperty('env', {
      HEADLAMP_MCP_TEST_OVERRIDE: 'explicit-value',
      EMPTY: '',
    });
  });

  it('reports and removes non-string environment values without discarding valid entries', () => {
    const errorSpy = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    (loadSettings as TestMock).mockReturnValue({
      mcp: {
        enabled: true,
        servers: [
          {
            name: 'valid',
            command: 'cmd',
            args: [],
            enabled: true,
            env: { VALID: 'value', EMPTY: '', NUMBER: 123, NULL: null, OBJECT: {}, BOOLEAN: false },
          },
        ],
      },
    });

    const entry = MCP.makeMcpServersFromSettings('/cfg', [])['valid'];
    expect(entry).toHaveProperty('env', { VALID: 'value', EMPTY: '' });
    expect(errorSpy).toHaveBeenCalledWith('Ignoring non-string MCP server environment values.');
  });

  it('normalizes Windows overrides so Path replaces the SDK baseline PATH', () => {
    (loadSettings as TestMock).mockReturnValue({
      mcp: {
        enabled: true,
        servers: [
          {
            name: 'valid',
            command: 'cmd',
            args: [],
            enabled: true,
            env: { Path: 'explicit-path' },
          },
        ],
      },
    });
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(MCP.makeMcpServersFromSettings('/cfg', [])['valid']).toHaveProperty('env', {
        PATH: 'explicit-path',
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it.each([false, true])(
    'isolates a real child process (explicit env=%s)',
    async grant => {
      testRunner.stubEnv('HEADLAMP_MCP_TEST_SECRET', 'parent-only');
      testRunner.stubEnv('HEADLAMP_MCP_TEST_OVERRIDE', 'parent-value');
      (loadSettings as TestMock).mockReturnValue({
        mcp: {
          enabled: true,
          servers: [
            {
              name: 'probe',
              command: process.execPath,
              args: [
                '-e',
                `
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0', method: 'env-probe', params: {
                parentLeaked: process.env.HEADLAMP_MCP_TEST_SECRET !== undefined,
                granted: process.env.HEADLAMP_MCP_TEST_OVERRIDE === 'explicit-value',
                hasPath: Boolean(process.env.PATH)
              }
            }) + String.fromCharCode(10));
            setInterval(() => {}, 1000);
          `,
              ],
              enabled: true,
              env: grant ? { HEADLAMP_MCP_TEST_OVERRIDE: 'explicit-value' } : undefined,
            },
          ],
        },
      });
      // Exercise Windows argument normalization even when this test runs on macOS/Linux.
      const originalPlatform = process.platform;
      let entry: ReturnType<typeof MCP.makeMcpServersFromSettings>[string];
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        entry = MCP.makeMcpServersFromSettings('/cfg', [])['probe'];
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
      if (entry.transport !== 'stdio') {
        throw new Error('Expected a stdio MCP configuration');
      }
      const transport = new StdioClientTransport(entry);
      let observed: unknown;
      transport.onmessage = message => {
        if ('params' in message) {
          observed = message.params;
        }
      };
      try {
        await transport.start();
        await testRunner.waitFor(
          () =>
            expect(observed).toEqual({
              parentLeaked: false,
              granted: grant,
              hasPath: Boolean(process.env.PATH),
            }),
          { timeout: 10_000 }
        );
      } finally {
        await transport.close();
      }
    },
    15_000
  );

  it('does not throw when server env is null or not a plain object, and drops it', () => {
    const errorSpy = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const mcpSettings = {
      enabled: true,
      servers: [
        {
          name: 'nullEnv',
          command: 'cmd',
          args: [],
          enabled: true,
          env: null,
        },
        {
          name: 'arrayEnv',
          command: 'cmd',
          args: [],
          enabled: true,
          env: ['not', 'an', 'object'],
        },
      ],
    };

    (loadSettings as TestMock).mockReturnValue({ mcp: mcpSettings });

    expect(() => MCP.makeMcpServersFromSettings('/cfg', ['clusterA'])).not.toThrow();

    const result = MCP.makeMcpServersFromSettings('/cfg', ['clusterA']);
    expect((result['nullEnv'] as any).env).toBeUndefined();
    expect((result['arrayEnv'] as any).env).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      'Ignoring invalid MCP server environment: expected an object.'
    );
  });

  it('expands HEADLAMP_CURRENT_CLUSTER placeholder using provided clusters[0]', () => {
    const mcpSettings = {
      enabled: true,
      servers: [
        {
          name: 'withCluster',
          command: 'cmd',
          args: ['connect', 'HEADLAMP_CURRENT_CLUSTER'],
          enabled: true,
        },
      ],
    };

    (loadSettings as TestMock).mockReturnValue({ mcp: mcpSettings });

    const result = MCP.makeMcpServersFromSettings('/cfg', ['my-current-cluster']);

    expect(result).toHaveProperty('withCluster');
    const entry = result['withCluster'] as any;
    // the expand function should have replaced the placeholder
    expect(entry.args).toEqual(['connect', 'my-current-cluster']);
  });

  it('redacts expanded args when MCP debug logging is enabled', () => {
    process.env.HEADLAMP_MCP_DEBUG = 'true';
    const logSpy = testRunner.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const mcpSettings = {
        enabled: true,
        servers: [
          {
            name: 'withSecret',
            command: 'cmd',
            args: ['--token=secret-value', 'HEADLAMP_CURRENT_CLUSTER'],
            enabled: true,
          },
        ],
      };

      (loadSettings as TestMock).mockReturnValue({ mcp: mcpSettings });

      MCP.makeMcpServersFromSettings('/cfg', ['prod-cluster']);

      expect(logSpy).toHaveBeenCalledWith('Expanded args for MCP server:', {
        serverName: '[REDACTED]',
        expandedArgs: ['[REDACTED]', '[REDACTED]'],
      });
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('settingsChanges', () => {
  it('reports enabling and added servers when current is null', () => {
    const nextSettings = {
      enabled: true,
      servers: [{ name: 's1', command: 'cmd1', args: [], enabled: true }],
    };

    const result = MCP.settingsChanges(null, nextSettings as any);
    expect(result).toContain('• MCP will be ENABLED');
    expect(result).toContain('• ADD server: "s1" (cmd1)');
  });

  it('returns empty array when both current and next settings are null', () => {
    const result = MCP.settingsChanges(null, null as any);
    expect(result).toEqual([]);
  });

  it('reports disabling and removed servers when next is null', () => {
    const current = {
      enabled: true,
      servers: [
        { name: 's1', command: 'cmd1', args: [], enabled: true },
        { name: 's2', command: 'cmd2', args: [], enabled: true },
      ],
    };

    const result = MCP.settingsChanges(current as any, null as any);
    expect(result).toContain('• MCP will be DISABLED');
    expect(result).toContain('• REMOVE server: "s1"');
    expect(result).toContain('• REMOVE server: "s2"');
  });

  it('reports disabling when enabled -> disabled and no servers', () => {
    const current = { enabled: true, servers: [] };
    const next = { enabled: false, servers: [] };

    const result = MCP.settingsChanges(current as any, next as any);
    expect(result).toEqual(['• MCP will be DISABLED']);
  });

  it('detects added, removed and modified servers including command/args/env/enable changes', () => {
    const current = {
      enabled: true,
      servers: [
        { name: 'keep', command: 'cmd', args: ['a'], enabled: true, env: { X: '1' } },
        { name: 'removed', command: 'rm', args: [], enabled: true },
        { name: 'modified', command: 'old', args: ['one'], enabled: true, env: { A: 'a' } },
      ],
    };

    const next = {
      enabled: true,
      servers: [
        { name: 'keep', command: 'cmd', args: ['a'], enabled: true, env: { X: '1' } }, // unchanged
        { name: 'added', command: 'new', args: [], enabled: true }, // new
        {
          name: 'modified',
          command: 'newcmd',
          args: ['one', 'two'],
          enabled: false, // toggled
          env: { A: 'b' }, // changed
        },
      ],
    };

    const result = MCP.settingsChanges(current as any, next as any);

    expect(result).toEqual(
      expect.arrayContaining(['• ADD server: "added" (new)', '• REMOVE server: "removed"'])
    );

    // find the modify message for 'modified' server
    const modifyMsg = result.find(r => r.startsWith('• MODIFY server "modified"'));
    expect(modifyMsg).toBeDefined();
    // should mention enable/disable, command change, args change, and env change
    expect(modifyMsg).toMatch(/enable|disable/);
    expect(modifyMsg).toMatch(/change command: "old" → "newcmd"/);
    expect(modifyMsg).toMatch(/change arguments: \["one"\] → \["one","two"\]/);
    expect(modifyMsg).toMatch(/change environment variables/);
  });

  it('returns empty array when there are no changes', () => {
    const s = {
      enabled: true,
      servers: [{ name: 's', command: 'c', args: ['x'], enabled: true, env: { K: 'v' } }],
    };

    const result = MCP.settingsChanges(s as any, s as any);
    expect(result).toEqual([]);
  });
});
