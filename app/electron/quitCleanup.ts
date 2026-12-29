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

import { execFile, execFileSync, spawn } from 'child_process';
import path from 'path';

interface BeforeQuitEvent {
  preventDefault(): void;
}

interface QuitLifecycleApp {
  on(
    event: 'before-quit' | 'will-quit' | 'quit',
    listener: (event: BeforeQuitEvent) => void
  ): unknown;
  quit(): void;
}

/** Minimal child-process contract needed to shut down the backend cleanly. */
export interface StoppableBackendProcess {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdin?: { destroy(): void } | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'exit', listener: () => void): unknown;
  off(event: 'exit', listener: () => void): unknown;
}

/** Timing and platform options for stopping the backend child process. */
export interface StopBackendOptions {
  /** Maximum time to wait for a graceful SIGTERM exit before escalating. */
  gracefulTimeoutMs?: number;
  /** Maximum time to wait for forced termination to complete. */
  forceTimeoutMs?: number;
  /** Signal the detached POSIX process group (-pid) before falling back to the child handle. */
  processGroup?: boolean;
  /** Target platform override for unit tests. */
  platform?: NodeJS.Platform;
  /**
   * Allow forceStopBackendProcessSync to SIGKILL an owned POSIX process group even after its
   * leader exited (used only when will-quit already started shutting down that live child).
   */
  allowExitedLeaderGroupKill?: boolean;
}

const GROUP_POLL_INTERVAL_MS = 50;

function hasProcessExited(child: StoppableBackendProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function windowsTaskkillPath(): string {
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.win32.join(windowsRoot, 'System32', 'taskkill.exe');
}

function sendDirectSignal(
  child: StoppableBackendProcess,
  signal: NodeJS.Signals
): 'signaled' | 'gone' | 'failed' {
  if (hasProcessExited(child)) {
    return 'gone';
  }
  try {
    return child.kill(signal) ? 'signaled' : 'failed';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return 'gone';
    }
    console.error(`Failed to send ${signal} to backend process ${child.pid}:`, error);
    return 'failed';
  }
}

function signalProcessGroupById(
  pgid: number,
  signal: NodeJS.Signals
): 'signaled' | 'gone' | 'failed' {
  try {
    process.kill(-pgid, signal);
    return 'signaled';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return 'gone';
    }
    console.error(`Failed to send ${signal} to backend process group ${pgid}:`, error);
    return 'failed';
  }
}

function sendPosixSignal(
  child: StoppableBackendProcess,
  signal: NodeJS.Signals,
  processGroup: boolean
): 'signaled-group' | 'signaled-direct' | 'gone' | 'failed' {
  if (hasProcessExited(child) || !child.pid) {
    return 'gone';
  }
  if (!processGroup) {
    const result = sendDirectSignal(child, signal);
    return result === 'signaled' ? 'signaled-direct' : result;
  }
  try {
    process.kill(-child.pid, signal);
    return 'signaled-group';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      console.error(`Failed to send ${signal} to backend process group ${child.pid}:`, error);
    }
    // Fall back to the direct child handle if group signaling fails while the child is still alive.
    const fallback = sendDirectSignal(child, signal);
    return fallback === 'signaled' ? 'signaled-direct' : fallback;
  }
}

type ProcessGroupState = 'exited' | 'alive' | 'unknown';

function probeProcessGroup(pgid: number): 'present' | 'exited' {
  try {
    process.kill(-pgid, 0);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'exited' : 'present';
  }
}

function getProcessGroupState(pgid: number, timeoutMs: number): Promise<ProcessGroupState> {
  if (probeProcessGroup(pgid) === 'exited') {
    return Promise.resolve('exited');
  }
  // `kill(-pgid, 0)` also succeeds for unreaped zombies; inspect `ps` to ignore state Z.
  return new Promise(resolve => {
    const resolveUnknown = () => {
      resolve(probeProcessGroup(pgid) === 'exited' ? 'exited' : 'unknown');
    };
    try {
      execFile(
        'ps',
        ['-A', '-o', 'pgid=', '-o', 'stat='],
        { timeout: Math.max(50, Math.min(timeoutMs, 1_000)) },
        (error, stdout) => {
          if (error || typeof stdout !== 'string') {
            resolveUnknown();
            return;
          }
          const lines = stdout.trim() ? stdout.trim().split('\n') : [];
          const hasLiveMember = lines.some(line => {
            const parts = line.trim().split(/\s+/);
            return parts.length >= 2 && Number(parts[0]) === pgid && !parts[1].startsWith('Z');
          });
          resolve(hasLiveMember ? 'alive' : 'exited');
        }
      );
    } catch {
      resolveUnknown();
    }
  });
}

async function waitForProcessGroupExit(
  pgid: number,
  timeoutMs: number
): Promise<ProcessGroupState> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const remaining = deadline - Date.now();
    const state = await getProcessGroupState(pgid, remaining);
    if (state !== 'alive') {
      return state;
    }
    const waitMs = deadline - Date.now();
    if (waitMs <= 0) {
      return 'alive';
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, Math.min(GROUP_POLL_INTERVAL_MS, waitMs));
      timer.unref?.();
    });
  }
}

function waitForExit(
  child: StoppableBackendProcess,
  timeoutMs: number
): { promise: Promise<boolean>; cancel: () => void } {
  let cancel = () => {};
  const promise = new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    timer.unref?.();
    cancel = () => finish(hasProcessExited(child));
    child.once('exit', onExit);
    if (hasProcessExited(child)) {
      onExit();
    }
  });
  return { promise, cancel };
}

function forceKillWindowsTree(
  child: StoppableBackendProcess,
  timeoutMs: number
): Promise<'signaled' | 'gone' | 'failed'> {
  if (hasProcessExited(child) || !child.pid) {
    return Promise.resolve('gone');
  }
  let killer: ReturnType<typeof spawn>;
  try {
    killer = spawn(windowsTaskkillPath(), ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch (error) {
    console.error(`Failed to launch taskkill for backend pid ${child.pid}:`, error);
    return Promise.resolve('failed');
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: 'signaled' | 'gone' | 'failed') => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      killer.off('exit', onExit);
      killer.off('error', onError);
      resolve(result);
    };
    const onExit = (code: number | null) => {
      if (code === 0) {
        finish('signaled');
        return;
      }
      finish(hasProcessExited(child) ? 'gone' : 'failed');
    };
    const onError = (error: Error) => {
      console.error(`Failed to run taskkill for backend pid ${child.pid}:`, error);
      finish('failed');
    };
    const timer = setTimeout(() => {
      killer.kill?.();
      finish('failed');
    }, timeoutMs);
    timer.unref?.();
    killer.once('exit', onExit);
    killer.once('error', onError);
  });
}

/**
 * Stops the backend process. On POSIX, sends SIGTERM, waits for the process (and any process-group
 * members) to exit, and escalates to SIGKILL. On Windows, terminates the process tree directly
 * with `taskkill /T /F` (with a direct kill fallback) because `child.kill('SIGTERM')` triggers
 * `TerminateProcess` and can leave child processes running.
 *
 * The default POSIX timeouts (6s graceful + 2s forced) fit inside createBeforeQuitHandler's 10s
 * deadline while giving the Go backend's 5s HTTP shutdown timeout room to finish cleanup.
 *
 * @param child - Backend child process spawned by the desktop app.
 * @param options - Optional timeout, process-group, and platform overrides.
 * @returns True if the process (and owned POSIX group, when signaled) is no longer running.
 */
export async function stopBackendProcess(
  child: StoppableBackendProcess,
  options: StopBackendOptions = {}
): Promise<boolean> {
  const {
    gracefulTimeoutMs = 6_000,
    forceTimeoutMs = 2_000,
    processGroup = true,
    platform = process.platform,
  } = options;

  if (hasProcessExited(child) || !child.pid) {
    return true;
  }

  const pid = child.pid;
  const gracefulDeadline = Date.now() + gracefulTimeoutMs;
  child.stdin?.destroy();

  let groupSignaled = false;
  let groupExitState: ProcessGroupState | undefined;
  if (platform !== 'win32') {
    const gracefulWait = waitForExit(child, gracefulTimeoutMs);
    const termResult = sendPosixSignal(child, 'SIGTERM', processGroup);
    groupSignaled = termResult === 'signaled-group';

    if (termResult === 'gone') {
      gracefulWait.cancel();
      return true;
    }
    if (termResult === 'signaled-group' || termResult === 'signaled-direct') {
      if (await gracefulWait.promise) {
        if (!groupSignaled) {
          return true;
        }
        groupExitState = await waitForProcessGroupExit(pid, gracefulDeadline - Date.now());
        if (groupExitState === 'exited') {
          return true;
        }
      }
    } else {
      gracefulWait.cancel();
    }

    if (hasProcessExited(child) && !groupSignaled) {
      return true;
    }

    let warningMessage: string;
    if (termResult === 'failed') {
      warningMessage = `Failed to stop backend process ${pid} with SIGTERM; forcing termination.`;
    } else if (groupExitState === 'unknown') {
      warningMessage = `Unable to inspect backend process group ${pid} after SIGTERM; forcing termination.`;
    } else if (hasProcessExited(child)) {
      warningMessage = `Backend process group ${pid} still has running processes after SIGTERM (${gracefulTimeoutMs}ms); forcing termination.`;
    } else {
      warningMessage = `Backend process ${pid} did not exit after SIGTERM (${gracefulTimeoutMs}ms); forcing termination.`;
    }
    console.warn(warningMessage);
  }

  const forceDeadline = Date.now() + forceTimeoutMs;
  const forceWait = hasProcessExited(child) ? null : waitForExit(child, forceTimeoutMs);
  let forceResult: 'signaled' | 'gone' | 'failed';
  if (platform === 'win32') {
    forceResult = await forceKillWindowsTree(child, forceTimeoutMs);
    if (forceResult === 'failed' && !hasProcessExited(child)) {
      forceResult = sendDirectSignal(child, 'SIGKILL');
    }
  } else if (groupSignaled) {
    forceResult = signalProcessGroupById(pid, 'SIGKILL');
  } else {
    forceResult = sendDirectSignal(child, 'SIGKILL');
  }

  if (forceResult === 'gone') {
    forceWait?.cancel();
    return true;
  }
  if (forceResult === 'failed') {
    forceWait?.cancel();
    return hasProcessExited(child) && !groupSignaled;
  }

  if (forceWait && !(await forceWait.promise)) {
    console.error(
      `Backend process ${pid} did not exit after forced termination (${forceTimeoutMs}ms).`
    );
    return false;
  }
  if (groupSignaled) {
    const postForceState = await waitForProcessGroupExit(pid, forceDeadline - Date.now());
    if (postForceState === 'alive') {
      console.error(
        `Backend process group ${pid} still has running processes after forced termination (${forceTimeoutMs}ms).`
      );
      return false;
    }
    if (postForceState === 'unknown') {
      console.warn(
        `Unable to verify exit of backend process group ${pid} after forced termination.`
      );
    }
  }
  return true;
}

/**
 * Synchronously force-stops a backend process as a last-resort fallback during Electron's quit event.
 *
 * @param child - Backend child process that did not finish exiting during will-quit.
 * @param options - Optional timeout, process-group, and platform overrides.
 */
export function forceStopBackendProcessSync(
  child: StoppableBackendProcess,
  options: Pick<
    StopBackendOptions,
    'processGroup' | 'platform' | 'forceTimeoutMs' | 'allowExitedLeaderGroupKill'
  > = {}
): void {
  const {
    processGroup = true,
    platform = process.platform,
    forceTimeoutMs = 2_000,
    allowExitedLeaderGroupKill = false,
  } = options;
  if (!child.pid) {
    return;
  }

  const leaderExited = hasProcessExited(child);
  if (leaderExited) {
    if (allowExitedLeaderGroupKill && processGroup && platform !== 'win32') {
      signalProcessGroupById(child.pid, 'SIGKILL');
    }
    return;
  }

  child.stdin?.destroy();

  if (platform === 'win32') {
    try {
      execFileSync(windowsTaskkillPath(), ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: forceTimeoutMs,
      });
    } catch (error) {
      if (!hasProcessExited(child)) {
        console.error(`Failed to terminate backend process ${child.pid}:`, error);
        sendDirectSignal(child, 'SIGKILL');
      }
    }
    return;
  }

  sendPosixSignal(child, 'SIGKILL', processGroup);
}

/**
 * Wires Electron's quit lifecycle so window teardown (`beforeunload`) runs while the backend is
 * still reachable, and backend shutdown waits in `will-quit` before the final `quit` fallback.
 *
 * @param app - Electron app emitter exposing `on` and `quit`.
 * @param handlers - Lifecycle cleanup callbacks.
 */
export function registerQuitLifecycle(
  app: QuitLifecycleApp,
  handlers: {
    cleanupBeforeQuit: () => Promise<void>;
    stopBackend: () => Promise<void>;
  }
): void {
  app.on(
    'before-quit',
    createBeforeQuitHandler(handlers.cleanupBeforeQuit, () => app.quit())
  );
  app.on(
    'will-quit',
    createBeforeQuitHandler(handlers.stopBackend, () => app.quit())
  );
}

/**
 * Prevents Electron from quitting until asynchronous cleanup settles or its deadline expires.
 *
 * @param cleanup - Asynchronous application cleanup to start once.
 * @param quit - Resumes Electron quit on a new event-loop turn after cleanup or timeout.
 * @param reportError - Reports cleanup rejection or timeout.
 * @param timeoutMs - Maximum time to keep Electron's quit event prevented.
 * @returns An Electron before-quit event handler.
 */
export function createBeforeQuitHandler(
  cleanup: () => Promise<void>,
  quit: () => void,
  reportError: (error: unknown) => void = error => console.error('Quit cleanup failed:', error),
  timeoutMs = 10_000
): (event: BeforeQuitEvent) => void {
  let cleanupStarted = false;
  let readyToQuit = false;

  return event => {
    if (readyToQuit) {
      return;
    }
    event.preventDefault();
    if (cleanupStarted) {
      return;
    }
    cleanupStarted = true;
    let cleanupPromise: Promise<void>;
    try {
      cleanupPromise = cleanup();
    } catch (error) {
      cleanupPromise = Promise.reject(error);
    }
    let timeout: ReturnType<typeof setTimeout>;
    const cleanupDeadline = new Promise<void>((_resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`Quit cleanup did not settle within ${timeoutMs}ms.`)),
        timeoutMs
      );
      timeout.unref?.();
    });
    void Promise.race([cleanupPromise, cleanupDeadline])
      .catch(reportError)
      .finally(() => {
        clearTimeout(timeout);
        readyToQuit = true;
        setImmediate(quit);
      });
  };
}
