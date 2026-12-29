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

import { spawn, spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import { createServer } from 'net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBeforeQuitHandler,
  forceStopBackendProcessSync,
  registerQuitLifecycle,
  stopBackendProcess,
} from './quitCleanup';

const childProcessMocks = vi.hoisted(() => ({
  execFile: null as null | ((...args: unknown[]) => unknown),
  execFileSync: vi.fn(),
  spawn: null as null | ((...args: unknown[]) => unknown),
}));
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: (...args: unknown[]) =>
      (childProcessMocks.execFile ?? (actual.execFile as (...a: unknown[]) => unknown))(...args),
    execFileSync: (...args: unknown[]) => childProcessMocks.execFileSync(...args),
    spawn: (...args: unknown[]) =>
      (childProcessMocks.spawn ?? (actual.spawn as (...a: unknown[]) => unknown))(...args),
  };
});

beforeEach(() => {
  childProcessMocks.execFile = null;
  childProcessMocks.execFileSync.mockReset();
  childProcessMocks.spawn = null;
});

it('resumes quit outside the original before-quit dispatch turn', async () => {
  let dispatchingBeforeQuit = true;
  const quit = vi.fn(() => dispatchingBeforeQuit);
  setImmediate(() => {
    dispatchingBeforeQuit = false;
  });
  const handler = createBeforeQuitHandler(() => Promise.resolve(), quit);

  handler({ preventDefault: vi.fn() });

  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  expect(quit.mock.results[0].value).toBe(false);
});

it('prevents quit until cleanup settles, then resumes once', async () => {
  let finishCleanup!: () => void;
  const cleanup = vi.fn(() => new Promise<void>(resolve => (finishCleanup = resolve)));
  const quit = vi.fn();
  const handler = createBeforeQuitHandler(cleanup, quit);
  const firstEvent = { preventDefault: vi.fn() };
  const repeatedEvent = { preventDefault: vi.fn() };

  handler(firstEvent);
  handler(repeatedEvent);

  expect(firstEvent.preventDefault).toHaveBeenCalledOnce();
  expect(repeatedEvent.preventDefault).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(quit).not.toHaveBeenCalled();

  finishCleanup();
  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());

  const resumedEvent = { preventDefault: vi.fn() };
  handler(resumedEvent);
  expect(resumedEvent.preventDefault).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
});

it('resumes quit after reporting a cleanup failure', async () => {
  const error = new Error('cleanup failed');
  const reportError = vi.fn();
  const quit = vi.fn();
  const handler = createBeforeQuitHandler(() => Promise.reject(error), quit, reportError);

  handler({ preventDefault: vi.fn() });

  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  expect(reportError).toHaveBeenCalledWith(error);
});

it('resumes quit after the cleanup deadline', async () => {
  vi.useFakeTimers();
  try {
    const cleanup = vi.fn(() => new Promise<void>(() => {}));
    const reportError = vi.fn();
    const quit = vi.fn();
    const handler = createBeforeQuitHandler(cleanup, quit, reportError, 10_000);

    handler({ preventDefault: vi.fn() });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(quit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(reportError).toHaveBeenCalledWith(
      new Error('Quit cleanup did not settle within 10000ms.')
    );
    await vi.runOnlyPendingTimersAsync();
    expect(quit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

function spawnListeningChild(script: string) {
  return spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function waitForFirstLine(child: ReturnType<typeof spawnListeningChild>): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline !== -1) {
        cleanup();
        resolve(buffer.slice(0, newline));
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Child exited early (code=${code}, signal=${signal})`));
    };
    const cleanup = () => {
      child.stdout.off('data', onData);
      child.off('exit', onExit);
    };
    child.stdout.on('data', onData);
    child.once('exit', onExit);
  });
}

function canBindPort(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

function isPidAlive(pid: number): boolean {
  const probe = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  if (!probe()) {
    return false;
  }
  if (process.platform === 'win32') {
    return true;
  }
  // `process.kill(pid, 0)` succeeds for unreaped zombies; inspect `ps` to ignore state Z.
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], {
    encoding: 'utf8',
    timeout: 1_000,
  });
  if (result.error || result.status !== 0) {
    return probe();
  }
  const state = result.stdout.trim();
  return state.length > 0 && !state.startsWith('Z');
}

describe('stopBackendProcess', () => {
  it('returns true without signaling an already-exited or pid-less process', async () => {
    const exitedStdin = { destroy: vi.fn() };
    const exitedKill = vi.fn(() => true);
    const exited = Object.assign(new EventEmitter(), {
      pid: 12345,
      exitCode: 0,
      signalCode: null,
      stdin: exitedStdin,
      kill: exitedKill,
    });

    await expect(stopBackendProcess(exited)).resolves.toBe(true);
    expect(exitedStdin.destroy).not.toHaveBeenCalled();
    expect(exitedKill).not.toHaveBeenCalled();

    const noPidKill = vi.fn(() => true);
    const noPid = Object.assign(new EventEmitter(), {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      stdin: { destroy: vi.fn() },
      kill: noPidKill,
    });

    await expect(stopBackendProcess(noPid)).resolves.toBe(true);
    expect(noPidKill).not.toHaveBeenCalled();
  });

  it('falls back to the child handle when group signaling returns ESRCH', async () => {
    const esrch = Object.assign(new Error('No such process'), { code: 'ESRCH' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw esrch;
    });
    const child = Object.assign(new EventEmitter(), {
      pid: 54321,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: { destroy: vi.fn() },
      kill: vi.fn(() => {
        queueMicrotask(() => {
          child.signalCode = 'SIGTERM';
          child.emit('exit', null, 'SIGTERM');
        });
        return true;
      }),
    });

    try {
      await expect(
        stopBackendProcess(child, { platform: 'linux', gracefulTimeoutMs: 500 })
      ).resolves.toBe(true);
      expect(killSpy).toHaveBeenCalledWith(-54321, 'SIGTERM');
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    } finally {
      killSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'lets a SIGTERM-aware detached child exit gracefully before escalation',
    async () => {
      const child = spawnListeningChild(
        `const net = require('net');
         const s = net.createServer().listen(0, '127.0.0.1', () => {
           console.log(s.address().port);
         });
         process.on('SIGTERM', () => s.close(() => process.exit(0)));`
      );
      try {
        const port = Number(await waitForFirstLine(child));
        expect(await canBindPort(port)).toBe(false);

        await expect(
          stopBackendProcess(child, { gracefulTimeoutMs: 1_000, forceTimeoutMs: 1_000 })
        ).resolves.toBe(true);

        expect(child.exitCode).toBe(0);
        expect(child.signalCode).toBeNull();
        expect(await canBindPort(port)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL and frees the port when the child ignores SIGTERM',
    async () => {
      const child = spawnListeningChild(
        `const net = require('net');
         process.on('SIGTERM', () => {});
         const s = net.createServer().listen(0, '127.0.0.1', () => {
           console.log(s.address().port);
         });`
      );
      try {
        const port = Number(await waitForFirstLine(child));
        expect(await canBindPort(port)).toBe(false);

        await expect(
          stopBackendProcess(child, { gracefulTimeoutMs: 100, forceTimeoutMs: 1_000 })
        ).resolves.toBe(true);

        expect(child.signalCode).toBe('SIGKILL');
        expect(await canBindPort(port)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL and frees the port when the child is paused with SIGSTOP',
    async () => {
      const child = spawnListeningChild(
        `const net = require('net');
         const s = net.createServer().listen(0, '127.0.0.1', () => {
           console.log(s.address().port);
         });`
      );
      try {
        const port = Number(await waitForFirstLine(child));
        expect(await canBindPort(port)).toBe(false);

        process.kill(child.pid!, 'SIGSTOP');

        await expect(
          stopBackendProcess(child, { gracefulTimeoutMs: 100, forceTimeoutMs: 1_000 })
        ).resolves.toBe(true);

        expect(child.signalCode).toBe('SIGKILL');
        expect(await canBindPort(port)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'kills descendants in the detached process group on escalation',
    async () => {
      const child = spawnListeningChild(
        `const { spawn } = require('child_process');
         process.on('SIGTERM', () => {});
         const grandchild = spawn(
           process.execPath,
           ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"],
           { stdio: ['ignore', 'pipe', 'ignore'] }
         );
         grandchild.stdout.once('data', () => {
           console.log(grandchild.pid);
         });`
      );
      let grandchildPid = 0;
      try {
        grandchildPid = Number(await waitForFirstLine(child));
        expect(grandchildPid).toBeGreaterThan(0);
        expect(isPidAlive(grandchildPid)).toBe(true);

        await expect(
          stopBackendProcess(child, { gracefulTimeoutMs: 100, forceTimeoutMs: 1_000 })
        ).resolves.toBe(true);

        expect(child.signalCode).toBe('SIGKILL');
        await vi.waitFor(() => expect(isPidAlive(grandchildPid)).toBe(false));
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
        if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
          process.kill(grandchildPid, 'SIGKILL');
        }
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'escalates to SIGKILL when the leader exits on SIGTERM but a descendant keeps a port bound',
    async () => {
      const child = spawnListeningChild(
        `const { spawn } = require('child_process');
         process.on('SIGTERM', () => process.exit(0));
         const grandchild = spawn(
           process.execPath,
           [
             '-e',
             "const net = require('net'); process.on('SIGTERM', () => {}); const s = net.createServer().listen(0, '127.0.0.1', () => console.log(s.address().port));"
           ],
           { stdio: ['ignore', 'pipe', 'ignore'] }
         );
         grandchild.stdout.once('data', chunk => {
           console.log(JSON.stringify({ grandchildPid: grandchild.pid, port: Number(chunk.toString().trim()) }));
         });`
      );
      let grandchildPid = 0;
      try {
        const info = JSON.parse(await waitForFirstLine(child)) as {
          grandchildPid: number;
          port: number;
        };
        grandchildPid = info.grandchildPid;
        expect(grandchildPid).toBeGreaterThan(0);
        expect(isPidAlive(grandchildPid)).toBe(true);
        expect(await canBindPort(info.port)).toBe(false);

        await expect(
          stopBackendProcess(child, { gracefulTimeoutMs: 150, forceTimeoutMs: 1_000 })
        ).resolves.toBe(true);

        expect(child.exitCode).toBe(0);
        expect(child.signalCode).toBeNull();
        expect(isPidAlive(grandchildPid)).toBe(false);
        expect(await canBindPort(info.port)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
        if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
          process.kill(grandchildPid, 'SIGKILL');
        }
      }
    }
  );

  it('skips already-exited processes in forceStopBackendProcessSync', () => {
    const kill = vi.fn(() => true);
    const stdin = { destroy: vi.fn() };
    const child = Object.assign(new EventEmitter(), {
      pid: 99999,
      exitCode: 0,
      signalCode: null,
      stdin,
      kill,
    });

    forceStopBackendProcessSync(child);
    expect(stdin.destroy).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(childProcessMocks.execFileSync).not.toHaveBeenCalled();
  });

  it('signals an exited leader group in forceStopBackendProcessSync only when explicitly allowed', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const stdin = { destroy: vi.fn() };
    const child = Object.assign(new EventEmitter(), {
      pid: 67890,
      exitCode: 0,
      signalCode: null,
      stdin,
      kill: vi.fn(() => true),
    });

    try {
      forceStopBackendProcessSync(child, { platform: 'linux' });
      expect(killSpy).not.toHaveBeenCalled();

      forceStopBackendProcessSync(child, {
        platform: 'linux',
        allowExitedLeaderGroupKill: true,
      });
      expect(killSpy).toHaveBeenCalledWith(-67890, 'SIGKILL');
      expect(stdin.destroy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('passes a timeout to synchronous taskkill and falls back to SIGKILL on error', () => {
    const timeoutError = Object.assign(new Error('taskkill timed out'), { code: 'ETIMEDOUT' });
    childProcessMocks.execFileSync.mockImplementation(() => {
      throw timeoutError;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kill = vi.fn(() => true);
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      stdin: { destroy: vi.fn() },
      kill,
    });

    try {
      forceStopBackendProcessSync(child, { platform: 'win32', forceTimeoutMs: 1_250 });
      expect(childProcessMocks.execFileSync).toHaveBeenCalledWith(
        expect.stringMatching(/taskkill\.exe$/),
        ['/pid', '4242', '/T', '/F'],
        { windowsHide: true, timeout: 1_250 }
      );
      expect(kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('uses taskkill /T /F directly on win32 without calling SIGTERM first', async () => {
    const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const child = Object.assign(new EventEmitter(), {
      pid: 4321,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: { destroy: vi.fn() },
      kill: vi.fn(() => true),
    });
    const spawnMock = vi.fn(() => {
      queueMicrotask(() => {
        killer.emit('exit', 0);
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return killer;
    });
    childProcessMocks.spawn = spawnMock;

    await expect(
      stopBackendProcess(child, { platform: 'win32', gracefulTimeoutMs: 500, forceTimeoutMs: 500 })
    ).resolves.toBe(true);
    expect(child.stdin.destroy).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledWith(
      expect.stringMatching(/taskkill\.exe$/),
      ['/pid', '4321', '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' }
    );
  });

  it('falls back to SIGKILL on win32 when taskkill fails while the child is still alive', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const child = Object.assign(new EventEmitter(), {
      pid: 4322,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: { destroy: vi.fn() },
      kill: vi.fn(() => {
        queueMicrotask(() => {
          child.signalCode = 'SIGKILL';
          child.emit('exit', null, 'SIGKILL');
        });
        return true;
      }),
    });
    const spawnMock = vi.fn(() => {
      queueMicrotask(() => {
        killer.emit('error', new Error('ENOENT'));
      });
      return killer;
    });
    childProcessMocks.spawn = spawnMock;

    try {
      await expect(
        stopBackendProcess(child, {
          platform: 'win32',
          gracefulTimeoutMs: 500,
          forceTimeoutMs: 500,
        })
      ).resolves.toBe(true);
      expect(spawnMock).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('returns true without SIGKILL when ps fails and kill(-pgid, 0) reports ESRCH', async () => {
    const esrch = Object.assign(new Error('No such process'), { code: 'ESRCH' });
    let probeCount = 0;
    const child = Object.assign(new EventEmitter(), {
      pid: 55555,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: { destroy: vi.fn() },
      kill: vi.fn(() => true),
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -55555 && signal === 'SIGTERM') {
        queueMicrotask(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        return true;
      }
      if (pid === -55555 && signal === 0) {
        probeCount += 1;
        if (probeCount === 1) {
          return true;
        }
        throw esrch;
      }
      throw new Error(`Unexpected process.kill(${String(pid)}, ${String(signal)})`);
    });
    const execFileMock = vi.fn((_cmd, _args, _opts, cb) => {
      (cb as (error: Error | null, stdout?: unknown) => void)(new Error('ps failed'));
    });
    childProcessMocks.execFile = execFileMock;

    try {
      const startedAt = Date.now();
      await expect(
        stopBackendProcess(child, {
          platform: 'linux',
          gracefulTimeoutMs: 6_000,
          forceTimeoutMs: 2_000,
        })
      ).resolves.toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(execFileMock).toHaveBeenCalledTimes(1);
      expect(killSpy).not.toHaveBeenCalledWith(-55555, 'SIGKILL');
    } finally {
      killSpy.mockRestore();
    }
  });

  it.each([
    [
      'error',
      (_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) =>
        (cb as (error: Error | null, stdout?: unknown) => void)(new Error('ps unavailable')),
    ],
    [
      'non-string stdout',
      (_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) =>
        (cb as (error: Error | null, stdout?: unknown) => void)(null, Buffer.from('')),
    ],
    [
      'synchronous throw',
      () => {
        throw new Error('execFile failed');
      },
    ],
  ])(
    'stops polling without stalling or leaving cleanup pending when ps fails (%s)',
    async (_label, mockExecFile) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const child = Object.assign(new EventEmitter(), {
        pid: 55556,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin: { destroy: vi.fn() },
        kill: vi.fn(() => true),
      });
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid === -55556 && signal === 'SIGTERM') {
          queueMicrotask(() => {
            child.exitCode = 0;
            child.emit('exit', 0, null);
          });
          return true;
        }
        if (pid === -55556 && (signal === 0 || signal === 'SIGKILL')) {
          return true;
        }
        throw new Error(`Unexpected process.kill(${String(pid)}, ${String(signal)})`);
      });
      const execFileMock = vi.fn(mockExecFile);
      childProcessMocks.execFile = execFileMock;

      try {
        const startedAt = Date.now();
        await expect(
          stopBackendProcess(child, {
            platform: 'linux',
            gracefulTimeoutMs: 6_000,
            forceTimeoutMs: 2_000,
          })
        ).resolves.toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(execFileMock).toHaveBeenCalledTimes(2);
        expect(
          killSpy.mock.calls.filter(([pid, sig]) => pid === -55556 && sig === 'SIGKILL')
        ).toHaveLength(1);
        expect(warnSpy).toHaveBeenCalledTimes(2);
      } finally {
        killSpy.mockRestore();
        warnSpy.mockRestore();
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'allows renderer beforeunload terminal cleanup to run before stopping the backend',
    async () => {
      const order: string[] = [];
      let backendStopped = false;
      const app = Object.assign(new EventEmitter(), {
        quit: vi.fn(() => {
          const beforeQuitEvent = { preventDefault: vi.fn() };
          app.emit('before-quit', beforeQuitEvent);
          if (beforeQuitEvent.preventDefault.mock.calls.length > 0) {
            return;
          }
          // Electron closes windows and fires renderer beforeunload before will-quit.
          if (!order.includes('terminal-exit-sent')) {
            order.push(backendStopped ? 'terminal-exit-after-stop' : 'terminal-exit-sent');
          }
          const willQuitEvent = { preventDefault: vi.fn() };
          app.emit('will-quit', willQuitEvent);
          if (willQuitEvent.preventDefault.mock.calls.length > 0) {
            return;
          }
          order.push('quit');
          app.emit('quit');
        }),
      });

      const child = spawnListeningChild(
        `const net = require('net');
         const s = net.createServer().listen(0, '127.0.0.1', () => {
           console.log(s.address().port);
         });`
      );
      try {
        const port = Number(await waitForFirstLine(child));
        process.kill(child.pid!, 'SIGSTOP');

        registerQuitLifecycle(app, {
          cleanupBeforeQuit: async () => {
            order.push('before-quit-cleanup');
          },
          stopBackend: async () => {
            order.push('stop-backend-start');
            await stopBackendProcess(child, { gracefulTimeoutMs: 100, forceTimeoutMs: 1_000 });
            backendStopped = true;
            order.push('stop-backend-done');
          },
        });

        app.quit();

        await vi.waitFor(() => expect(order).toContain('quit'), { timeout: 2_000 });
        expect(order).toEqual([
          'before-quit-cleanup',
          'terminal-exit-sent',
          'stop-backend-start',
          'stop-backend-done',
          'quit',
        ]);
        expect(child.signalCode).toBe('SIGKILL');
        expect(await canBindPort(port)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'keeps before-quit pending until a SIGSTOPped backend is killed and releases its port',
    async () => {
      const child = spawnListeningChild(
        `const net = require('net');
         const s = net.createServer().listen(0, '127.0.0.1', () => {
           console.log(s.address().port);
         });`
      );
      try {
        const port = Number(await waitForFirstLine(child));
        process.kill(child.pid!, 'SIGSTOP');

        const quit = vi.fn();
        const event = { preventDefault: vi.fn() };
        const handler = createBeforeQuitHandler(async () => {
          await stopBackendProcess(child, { gracefulTimeoutMs: 100, forceTimeoutMs: 1_000 });
        }, quit);

        handler(event);
        expect(event.preventDefault).toHaveBeenCalledOnce();
        expect(quit).not.toHaveBeenCalled();

        await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce(), { timeout: 2_000 });
        expect(child.signalCode).toBe('SIGKILL');
        expect(await canBindPort(port)).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
      }
    }
  );
});
