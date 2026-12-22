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

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MCPClient from './MCPClient';

vi.mock('electron', () => ({
  app: { getPath: vi.fn().mockReturnValue('/tmp') },
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { handle: vi.fn() },
}));

// Longer than the 2 second restart delay set in MCPSettings.
const AFTER_RESTART_DELAY_MS = 3000;

// A minimal MCP server that records its pid and cluster each time it starts.
const SERVER_CODE = `
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync(process.env.START_LOG, process.pid + ' ' + process.argv[2] + '\\n');
const inputSchema = { type: 'object', properties: { value: { type: 'string' } } };
const tools = ['echo', 'count'].map(name => ({ name, inputSchema }));
const handlers = {
  initialize: params => ({
    protocolVersion: params.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'test', version: '1.0.0' },
  }),
  'tools/list': () => ({ tools }),
  'tools/call': params => ({
    content: [{ type: 'text', text: params.arguments.value }],
    ...(params.name === 'count' && { structuredContent: { count: 42 } }),
  }),
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const reply = handlers[method]
    ? { result: handlers[method](params) }
    : { error: { code: -32601, message: 'Method not found' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\\n');
}).on('close', () => process.exit(0));
`;

let directory: string;
let startLog: string;
let client: MCPClient;

function runningServers(): Array<{ pid: number; cluster: string }> {
  return fs
    .readFileSync(startLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [pid, cluster] = line.split(' ');
      return { pid: Number(pid), cluster };
    })
    .filter(({ pid }) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
}

const runningClusters = () => runningServers().map(({ cluster }) => cluster);
const waitPastRestartDelay = () =>
  new Promise(resolve => setTimeout(resolve, AFTER_RESTART_DELAY_MS));

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-mcp-'));
  startLog = path.join(directory, 'starts.log');
  fs.writeFileSync(startLog, '');
  const serverPath = path.join(directory, 'server.cjs');
  fs.writeFileSync(serverPath, SERVER_CODE);
  const settingsPath = path.join(directory, 'settings.json');
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      mcp: {
        enabled: true,
        servers: [
          {
            name: 'local',
            command: process.execPath,
            args: [serverPath, 'HEADLAMP_CURRENT_CLUSTER'],
            env: { START_LOG: startLog },
            enabled: true,
          },
        ],
      },
    })
  );
  client = new MCPClient(path.join(directory, 'tools.json'), settingsPath);
});

afterEach(async () => {
  await client.cleanup();
  for (const { pid } of runningServers()) {
    process.kill(pid);
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

it('keeps only the current cluster server running after a switch and none after cleanup', async () => {
  await client.initialize();
  await client.handleClustersChange(['cluster-a']);
  const result = await (client as any).mcpExecuteTool('local__echo', { value: 'hi' }, 'call-1');
  expect(result).toMatchObject({ success: true, toolCallId: 'call-1' });
  expect(runningClusters()).toEqual(['cluster-a']);

  await client.handleClustersChange(['cluster-b']);
  await waitPastRestartDelay();
  expect(runningClusters()).toEqual(['cluster-b']);

  await client.cleanup();
  await waitPastRestartDelay();
  expect(runningClusters()).toEqual([]);
}, 30_000);

it('keeps structured content in tool results', async () => {
  await client.initialize();
  const call = (name: string) => (client as any).mcpExecuteTool(name, { value: 'hi' }, 'call-1');

  expect(await call('local__count')).toEqual({
    success: true,
    result: [{ type: 'text', text: 'hi', structuredContent: { count: 42 } }],
    toolCallId: 'call-1',
  });
  expect(await call('local__echo')).toMatchObject({ success: true, result: 'hi' });
}, 30_000);
