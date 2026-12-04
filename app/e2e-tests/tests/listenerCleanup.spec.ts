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

import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import fs from 'fs';
import { createServer, Server } from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { _electron, ElectronApplication, Page } from 'playwright';

const electronPath = require('electron') as string;
const appPath = path.resolve(__dirname, '../../');
const runCommandPath = path.resolve(
  __dirname,
  '../../../frontend/src/components/App/runCommand.ts'
);

let electronApp: ElectronApplication;
let electronPage: Page;
let backend: Server;
let userDataDirectory: string;
let commandDirectory: string;

/**
 * Persists consent for the command used by the Electron test.
 *
 * @param allowed - Whether `gh --version` is allowed to run.
 */
async function setCommandConsent(allowed: boolean): Promise<void> {
  const settingsDirectory = await electronApp.evaluate(({ app }) => app.getPath('userData'));
  fs.mkdirSync(settingsDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(settingsDirectory, 'settings.json'),
    JSON.stringify({ confirmedCommands: { 'gh --version': allowed } })
  );
}

test.describe('desktop listener cleanup', () => {
  test.beforeAll(async () => {
    const bundle = await build({
      entryPoints: [runCommandPath],
      bundle: true,
      format: 'iife',
      globalName: 'RunCommandModule',
      platform: 'browser',
      write: false,
    });
    userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-listener-e2e-'));
    commandDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-listener-command-'));
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(commandDirectory, 'gh.cmd'),
        '@echo gh version fixture\r\n@echo gh stderr fixture 1>&2\r\n'
      );
    } else {
      const commandPath = path.join(commandDirectory, 'gh');
      fs.writeFileSync(
        commandPath,
        '#!/bin/sh\nprintf "gh stderr fixture\\n" >&2\nprintf "gh version fixture\\n"\n',
        { mode: 0o755 }
      );
    }
    backend = createServer((request, response) => {
      if (request.url === '/config') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }

      response.writeHead(404).end();
    });
    await new Promise<void>(resolve => backend.listen(0, resolve));
    const port = (backend.address() as AddressInfo).port;
    electronApp = await _electron.launch({
      cwd: appPath,
      executablePath: electronPath,
      args: ['.', `--port=${port}`, `--user-data-dir=${userDataDirectory}`],
      env: {
        ...process.env,
        HOME: userDataDirectory,
        APPDATA: userDataDirectory,
        LOCALAPPDATA: userDataDirectory,
        XDG_CONFIG_HOME: userDataDirectory,
        XDG_DATA_HOME: userDataDirectory,
        PATH: `${commandDirectory}${path.delimiter}${process.env.PATH || ''}`,
        NODE_ENV: 'development',
        ELECTRON_DEV: 'true',
        ELECTRON_START_URL: 'data:text/html,<html></html>',
        EXTERNAL_SERVER: 'true',
        HEADLAMP_CHECK_FOR_UPDATES: 'false',
        HEADLAMP_MCP_ENABLE: 'false',
      },
    });
    electronPage = await electronApp.firstWindow();
    await electronPage.waitForLoadState('load');
    await electronPage.addInitScript(() => {
      (window as any).desktopApi.receive(
        'plugin-permission-secrets',
        (secrets: Record<string, unknown>) => {
          (window as any).listenerCleanupPermissionSecrets = secrets;
        }
      );
    });
    await electronPage.reload({ waitUntil: 'load' });
    await electronPage.evaluate(() => {
      (window as any).desktopApi.send('request-plugin-permission-secrets');
    });
    await expect
      .poll(() =>
        electronPage.evaluate(() => Boolean((window as any).listenerCleanupPermissionSecrets))
      )
      .toBe(true);
    await electronPage.addScriptTag({ content: bundle.outputFiles[0].text });
    await electronPage.evaluate(() => {
      (window as any).listenerCleanupInvocations = {};
      (window as any).runE2ECommand = async (label = 'last') => {
        const desktopApi = (window as any).desktopApi;
        const permissionSecrets = (window as any).listenerCleanupPermissionSecrets;
        const commandPermissionSecrets = { ...permissionSecrets };
        delete commandPermissionSecrets.startClusterProxy;
        const removedChannels: string[] = [];
        const invocations: Record<string, number> = {
          'command-stdout': 0,
          'command-stderr': 0,
          'command-exit': 0,
        };
        (window as any).listenerCleanupInvocations[label] = invocations;
        const receive = (
          channel: string,
          listener: (commandId: string, data: string | number) => void
        ) => {
          const unsubscribe = desktopApi.receive(
            channel,
            (commandId: string, data: string | number) => {
              invocations[channel]++;
              listener(commandId, data);
            }
          );
          return () => {
            removedChannels.push(channel);
            unsubscribe?.();
          };
        };
        const commandProcess = (window as any).RunCommandModule.runCommand(
          'gh',
          ['--version'],
          {},
          commandPermissionSecrets,
          desktopApi.send,
          receive
        );

        return await new Promise((resolve, reject) => {
          const stdout: string[] = [];
          const stderr: string[] = [];
          const timeout = window.setTimeout(
            () => reject(new Error('Timed out waiting for command-exit')),
            10000
          );
          commandProcess.stdout.on('data', (data: string) => stdout.push(data));
          commandProcess.stderr.on('data', (data: string) => stderr.push(data));
          commandProcess.on('exit', (code: number | null) => {
            window.clearTimeout(timeout);
            resolve({ code, stdout, stderr, removedChannels });
          });
        });
      };
    });
  });

  test.afterAll(async () => {
    await electronApp?.close();
    if (backend) {
      await new Promise<void>((resolve, reject) =>
        backend.close(error => (error ? reject(error) : resolve()))
      );
    }
    fs.rmSync(userDataDirectory, { force: true, recursive: true });
    fs.rmSync(commandDirectory, { force: true, recursive: true });
  });

  test('delivers complete command output before cleaning up listeners', async () => {
    await setCommandConsent(true);

    const result = await electronPage.evaluate(() => (window as any).runE2ECommand());

    expect(result.code).toBe(0);
    expect(result.stdout.join('')).toContain('gh version');
    expect(result.stderr.join('')).toContain('gh stderr fixture');
    expect(result.removedChannels).toEqual(['command-stdout', 'command-stderr', 'command-exit']);
  });

  test('keeps repeated command invocations isolated after listener cleanup', async () => {
    await setCommandConsent(true);

    const first = await electronPage.evaluate(() => (window as any).runE2ECommand('first'));
    const firstInvocations = await electronPage.evaluate(
      () => (window as any).listenerCleanupInvocations.first
    );
    expect(firstInvocations['command-stdout']).toBeGreaterThan(0);
    expect(firstInvocations['command-stderr']).toBeGreaterThan(0);
    expect(firstInvocations['command-exit']).toBe(1);

    const second = await electronPage.evaluate(() => (window as any).runE2ECommand('second'));
    const { firstAfterSecond, secondInvocations } = await electronPage.evaluate(() => ({
      firstAfterSecond: (window as any).listenerCleanupInvocations.first,
      secondInvocations: (window as any).listenerCleanupInvocations.second,
    }));

    expect(first.stdout.join('')).toContain('gh version');
    expect(second.stdout.join('')).toContain('gh version');
    expect(first.stderr.join('')).toContain('gh stderr fixture');
    expect(second.stderr.join('')).toContain('gh stderr fixture');
    expect(first.removedChannels).toEqual(['command-stdout', 'command-stderr', 'command-exit']);
    expect(second.removedChannels).toEqual(['command-stdout', 'command-stderr', 'command-exit']);
    expect(firstAfterSecond).toEqual(firstInvocations);
    expect(secondInvocations['command-stdout']).toBeGreaterThan(0);
    expect(secondInvocations['command-stderr']).toBeGreaterThan(0);
    expect(secondInvocations['command-exit']).toBe(1);
  });

  test('cleans up listeners when command consent is denied', async () => {
    await setCommandConsent(false);

    const result = await electronPage.evaluate(() => (window as any).runE2ECommand());

    expect(result).toEqual({
      code: -3,
      stdout: [],
      stderr: [],
      removedChannels: ['command-stdout', 'command-stderr', 'command-exit'],
    });
  });
});
