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

import {
  retireClusterPreparationRun,
  settleClusterPreparationRun,
} from '../lib/preparedClusterConnection';
import type { ClusterPreOpenHook } from '../redux/clusterProviderSlice';

const preOpenHooks = Object.assign(Object.create(null), { length: 0 }) as ClusterPreOpenHook[];
const preOpenHookPlugins = Object.assign(Object.create(null), { length: 0 }) as Array<
  string | undefined
>;
const activePreOpenHooks = new Map<string, number>();
let registeringPlugin: string | undefined;
const privateApply = Reflect.apply;
const privateIndexOf = Array.prototype.indexOf;
const privatePush = Array.prototype.push;
const PrivatePromise = Promise;
const privatePromiseResolve = Promise.resolve;
const privateThen = Promise.prototype.then;
const privateAddEventListener = AbortSignal.prototype.addEventListener;
const privateRemoveEventListener = AbortSignal.prototype.removeEventListener;
const privateStructuredClone = structuredClone;

/** Carries the plugin identity for a failed pre-open callback. */
export class ClusterPreOpenHookError extends Error {
  /** Plugin that registered the failing hook. */
  readonly pluginName: string;
  /** Original value thrown by the plugin. */
  readonly cause: unknown;

  constructor(pluginName: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'ClusterPreOpenHookError';
    this.pluginName = pluginName;
    this.cause = cause;
  }
}

/** Runs plugin code while retaining ownership for any pre-open hook it registers. */
export function withClusterPreOpenPlugin<T>(pluginName: string, action: () => T): T {
  const previous = registeringPlugin;
  registeringPlugin = pluginName;
  try {
    return action();
  } finally {
    registeringPlugin = previous;
  }
}

/** Returns the owner of a hook failure, when the app can safely identify it. */
export function getClusterPreOpenFailurePlugin(error: unknown): string | undefined {
  return error instanceof ClusterPreOpenHookError ? error.pluginName : undefined;
}

/** Reports whether a hook currently owns preparation for one cluster in this tab. */
export function isClusterPreOpenHookRunning(cluster: string): boolean {
  return (activePreOpenHooks.get(cluster) ?? 0) > 0;
}

/** Settles when the hook settles or preparation is aborted, whichever happens first. */
function runHookUntilAbort(
  hook: ClusterPreOpenHook,
  context: Parameters<ClusterPreOpenHook>[0],
  preparationRunId?: number
): Promise<void> {
  const signal = context.signal;
  if (!signal) {
    return hook(context);
  }
  if (signal.aborted) {
    return new PrivatePromise((_resolve, reject) =>
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    );
  }

  return new PrivatePromise<void>((resolve, reject) => {
    const onAbort = () => {
      if (preparationRunId !== undefined) {
        retireClusterPreparationRun(context.cluster, preparationRunId);
      }
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    privateApply(privateAddEventListener, signal, ['abort', onAbort, { once: true }]);
    const hookPromise = privateApply(privatePromiseResolve, PrivatePromise, [hook(context)]);
    privateApply(privateThen, hookPromise, [
      () => {
        if (preparationRunId !== undefined) {
          settleClusterPreparationRun(context.cluster, preparationRunId);
        }
        privateApply(privateRemoveEventListener, signal, ['abort', onAbort]);
        resolve();
      },
      (error: unknown) => {
        if (preparationRunId !== undefined) {
          settleClusterPreparationRun(context.cluster, preparationRunId);
        }
        privateApply(privateRemoveEventListener, signal, ['abort', onAbort]);
        reject(error);
      },
    ]);
  });
}

/** Registers a privileged callback outside renderer-visible Redux state. */
export function registerClusterPreOpenHook(hook: ClusterPreOpenHook): boolean {
  if (typeof hook !== 'function') {
    console.error('Ignoring cluster pre-open hook: expected a function');
    return false;
  }
  if (privateApply(privateIndexOf, preOpenHooks, [hook]) !== -1) {
    return false;
  }
  privateApply(privatePush, preOpenHooks, [hook]);
  privateApply(privatePush, preOpenHookPlugins, [registeringPlugin]);
  return true;
}

/** Returns whether callbacks are registered without exposing them. */
export function hasClusterPreOpenHooks(): boolean {
  return preOpenHooks.length > 0;
}

/** Runs callbacks by index so mutable global iterators cannot observe them. */
export async function runClusterPreOpenHooks(
  context: Parameters<ClusterPreOpenHook>[0] & { preparationRunId?: number },
  beforeEach: () => void
): Promise<void> {
  const hookCount = preOpenHooks.length;
  for (let index = 0; index < hookCount; index += 1) {
    beforeEach();
    activePreOpenHooks.set(context.cluster, (activePreOpenHooks.get(context.cluster) ?? 0) + 1);
    try {
      await runHookUntilAbort(
        preOpenHooks[index],
        {
          cluster: context.cluster,
          clusterConf: privateStructuredClone(context.clusterConf),
          reportProgress: context.reportProgress,
          signal: context.signal,
        },
        context.preparationRunId
      );
    } catch (error) {
      const pluginName = preOpenHookPlugins[index];
      if (!pluginName || (error instanceof DOMException && error.name === 'AbortError')) {
        throw error;
      }
      throw new ClusterPreOpenHookError(pluginName, error);
    } finally {
      const remaining = (activePreOpenHooks.get(context.cluster) ?? 1) - 1;
      if (remaining > 0) activePreOpenHooks.set(context.cluster, remaining);
      else activePreOpenHooks.delete(context.cluster);
    }
  }
}

/** Clears module state between isolated tests. */
export function resetClusterPreOpenHooksForTests(): void {
  preOpenHooks.length = 0;
  preOpenHookPlugins.length = 0;
  registeringPlugin = undefined;
  activePreOpenHooks.clear();
}
