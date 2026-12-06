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

import { ChildProcessWithoutNullStreams } from 'child_process';
import { app, dialog } from 'electron';
import { observeInternalBackendReady } from './backendToken';
import i18n from './i18next.config';

export interface HeadlessOptions {
  /** Function that starts the backend server process. */
  startServer: () => Promise<ChildProcessWithoutNullStreams>;
  /** Callback invoked when the server process starts successfully. */
  onSuccess?: (serverProcess: ChildProcessWithoutNullStreams) => void;
}

function reportStartupFailure(error: unknown): void {
  // Without this, a port-exhaustion or readiness failure leaves the user with
  // no browser window and no diagnostic.
  console.error('Failed to start the backend server:', error);
  const errorMessage = error instanceof Error ? error.message : String(error);
  dialog.showErrorBox(
    i18n.t('Headlamp failed to start'),
    i18n.t('The backend server could not be started:\n\n{{ error }}', {
      error: errorMessage,
    })
  );
  process.exitCode = 1;
  app.quit();
}

/**
 * Waits for the backend server to emit its post-bind `HEADLAMP_BACKEND_READY`
 * stdout marker before invoking `onListening`. If readiness is not confirmed
 * before `fallbackTimeoutMs` elapses, reports a startup failure instead of
 * opening the browser.
 */
export function waitForServerListening(
  serverProcess: ChildProcessWithoutNullStreams,
  onListening: () => void,
  fallbackTimeoutMs = 10000,
  onFailure: (error: Error) => void = reportStartupFailure
): () => void {
  let done = false;

  const cleanup = () => {
    stopObserving();
    serverProcess.off('exit', onExit);
    serverProcess.off('close', onExit);
    clearTimeout(fallbackTimer);
  };

  const trigger = () => {
    if (done) return;
    done = true;
    cleanup();
    onListening();
  };

  const onFallbackTimeout = () => {
    if (done) return;
    done = true;
    cleanup();
    onFailure(new Error(`Timed out after ${fallbackTimeoutMs}ms waiting for backend readiness`));
  };

  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (done) return;
    done = true;
    cleanup();
    onFailure(
      new Error(
        `Backend server exited before becoming ready (code=${code ?? 'null'}, signal=${
          signal ?? 'null'
        })`
      )
    );
  };

  const stopObserving = observeInternalBackendReady(serverProcess.stdout, trigger);
  const fallbackTimer = setTimeout(onFallbackTimeout, fallbackTimeoutMs);
  serverProcess.once('exit', onExit);
  serverProcess.once('close', onExit);

  return cleanup;
}

/**
 * Starts the backend server in headless mode and handles any startup failure cleanly.
 */
export async function startHeadlessMode(options: HeadlessOptions): Promise<void> {
  return options
    .startServer()
    .then(serverProcess => {
      options.onSuccess?.(serverProcess);
    })
    .catch(reportStartupFailure);
}
