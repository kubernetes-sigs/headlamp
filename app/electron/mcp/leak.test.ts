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

import { dialog } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MCPClient from './MCPClient';

vi.mock('electron', () => ({
  app: { getPath: vi.fn().mockReturnValue('/tmp') },
  dialog: { showMessageBox: vi.fn().mockResolvedValue({ response: 0 }) },
  ipcMain: { handle: vi.fn() },
}));

const SERVER_SCRIPT = `
const fs = require('node:fs');
fs.appendFileSync(process.env.LOG, process.pid + ' ' + process.argv[2] + '\\n');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
process.stdin.on('end', () => process.exit(0));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send(msg.id, {
      protocolVersion: msg.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'x', version: '1.0.0' },
    });
  } else if (msg.method === 'tools/list') {
    send(msg.id, {
      tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: { type: 'number' } } } }],
    });
  } else if (msg.method === 'tools/call') {
    send(msg.id, { content: [{ type: 'text', text: String(msg.params.arguments.value) }] });
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no method' } }) + '\\n');
  }
});
`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('MCPClient process lifecycle', () => {
  const tempDirs: string[] = [];
  const logFiles: string[] = [];

  function readRows(logPath: string): Array<[number, string]> {
    const content = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim() : '';
    if (!content) {
      return [];
    }
    return content
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [pidStr, clusterArg = ''] = line.split(' ');
        return [Number(pidStr), clusterArg];
      });
  }

  function runningRows(logPath: string): Array<[number, string]> {
    return readRows(logPath).filter(([pid]) => alive(pid));
  }

  function setupTestEnv(clusterArg = 'HEADLAMP_CURRENT_CLUSTER') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leak-'));
    tempDirs.push(dir);

    const logPath = path.join(dir, 'log');
    fs.writeFileSync(logPath, '');
    logFiles.push(logPath);

    const serverPath = path.join(dir, 'server.cjs');
    fs.writeFileSync(serverPath, SERVER_SCRIPT);

    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        mcp: {
          enabled: true,
          servers: [
            {
              name: 'local',
              command: process.execPath,
              args: [serverPath, clusterArg],
              env: { LOG: logPath },
              enabled: true,
            },
          ],
        },
      })
    );

    const cfgPath = path.join(dir, 'cfg.json');
    return { dir, logPath, serverPath, settingsPath, cfgPath };
  }

  afterEach(() => {
    for (const logPath of logFiles.splice(0)) {
      for (const [pid] of readRows(logPath)) {
        try {
          process.kill(pid);
        } catch {
          // ignore already-exited pids
        }
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not leak or respawn MCP servers across cluster switches or cleanup', async () => {
    const { logPath, settingsPath, cfgPath } = setupTestEnv();
    const client = new MCPClient(cfgPath, settingsPath) as any;

    try {
      await client.initialize();
      await client.handleClustersChange(['cluster-a']);

      const result = await client.mcpExecuteTool('local__echo', { value: 42 }, '1');
      expect(result?.success).toBe(true);
      expect(result?.error).toBeUndefined();
      expect(client.clientTools.map((tool: { name: string }) => tool.name)).toContain(
        'local__echo'
      );

      expect(readRows(logPath)).toHaveLength(1);
      expect(runningRows(logPath).map(([, cluster]) => cluster)).toEqual(['cluster-a']);

      const switches = ['cluster-b', 'cluster-c', 'cluster-d'];
      for (const [index, cluster] of switches.entries()) {
        await client.handleClustersChange([cluster]);
        await wait(4000);

        const startedCount = readRows(logPath).length;
        const aliveRows = runningRows(logPath);
        expect(startedCount).toBe(index + 2);
        expect(aliveRows).toHaveLength(1);
        expect(aliveRows[0][1]).toBe(cluster);
      }

      const startedBeforeCleanup = readRows(logPath).length;
      expect(startedBeforeCleanup).toBe(switches.length + 1);

      await client.cleanup();
      expect(runningRows(logPath)).toHaveLength(0);

      await wait(4000);
      expect(readRows(logPath)).toHaveLength(startedBeforeCleanup);
      expect(runningRows(logPath)).toHaveLength(0);
    } finally {
      await client.cleanup();
    }
  }, 60_000);

  it('does not respawn old MCP servers after mcpResetClient or mcpUpdateConfig', async () => {
    (dialog.showMessageBox as any).mockResolvedValue({ response: 0 });
    const { logPath, serverPath, settingsPath, cfgPath } = setupTestEnv();
    const client = new MCPClient(cfgPath, settingsPath) as any;

    try {
      await client.initialize();
      client.setMainWindow({} as Electron.BrowserWindow);
      await client.handleClustersChange(['cluster-a']);

      const initialResult = await client.mcpExecuteTool('local__echo', { value: 7 }, '1');
      expect(initialResult?.success).toBe(true);
      expect(readRows(logPath)).toHaveLength(1);
      const initialPid = runningRows(logPath)[0][0];

      const resetRes = await client.mcpResetClient();
      expect(resetRes).toEqual({ success: true });
      await wait(4000);

      expect(readRows(logPath)).toHaveLength(2);
      const afterResetAlive = runningRows(logPath);
      expect(afterResetAlive).toHaveLength(1);
      expect(afterResetAlive[0][0]).not.toBe(initialPid);
      expect(afterResetAlive[0][1]).toBe('cluster-a');

      const updateRes = await client.mcpUpdateConfig({
        enabled: true,
        servers: [
          {
            name: 'local',
            command: process.execPath,
            args: [serverPath, 'updated-arg'],
            env: { LOG: logPath },
            enabled: true,
          },
        ],
      });
      expect(updateRes).toEqual({ success: true });
      await wait(4000);

      expect(readRows(logPath)).toHaveLength(3);
      const afterUpdateAlive = runningRows(logPath);
      expect(afterUpdateAlive).toHaveLength(1);
      expect(afterUpdateAlive[0][1]).toBe('updated-arg');

      const disableRes = await client.mcpUpdateConfig({
        enabled: false,
        servers: [],
      });
      expect(disableRes).toEqual({ success: true });
      await wait(4000);

      expect(readRows(logPath)).toHaveLength(3);
      expect(runningRows(logPath)).toHaveLength(0);
    } finally {
      await client.cleanup();
    }
  }, 60_000);
});
