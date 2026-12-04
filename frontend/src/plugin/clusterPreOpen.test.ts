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

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClusterPreOpenHook } from '../redux/clusterProviderSlice';
import {
  registerClusterPreOpenHook,
  resetClusterPreOpenHooksForTests,
  runClusterPreOpenHooks,
} from './clusterPreOpen';

const context = (signal?: AbortSignal) => ({ cluster: 'test', clusterConf: null, signal });

describe('cluster pre-open hook progress', () => {
  afterEach(() => {
    resetClusterPreOpenHooksForTests();
  });

  it.each([false, true])(
    'ignores sequential late progress from a settled hook (abort signal: %s)',
    async withSignal => {
      let reportFromA!: (message: string) => void;
      let reportFromB!: (message: string) => void;
      let startedB!: () => void;
      let finishB!: () => void;
      const bStarted = new Promise<void>(resolve => {
        startedB = resolve;
      });
      const bFinished = new Promise<void>(resolve => {
        finishB = resolve;
      });
      const hookA = vi.fn<ClusterPreOpenHook>(async ({ reportProgress }) => {
        reportFromA = reportProgress!;
        reportFromA('A active');
      });
      const hookB = vi.fn<ClusterPreOpenHook>(async ({ reportProgress }) => {
        reportFromB = reportProgress!;
        reportFromB('B active');
        startedB();
        await bFinished;
        reportFromB('B finishing');
      });
      registerClusterPreOpenHook(hookA);
      registerClusterPreOpenHook(hookB);
      const reportProgress = vi.fn();
      const beforeEach = vi.fn();
      const signal = withSignal ? new AbortController().signal : undefined;
      const preparation = runClusterPreOpenHooks(
        { ...context(signal), reportProgress },
        beforeEach
      );

      await bStarted;
      reportFromA('A late');
      reportFromB('B still active');
      finishB();
      await preparation;
      reportFromA('A after completion');
      reportFromB('B after completion');

      expect(beforeEach).toHaveBeenCalledTimes(2);
      expect(reportProgress.mock.calls).toEqual([
        ['A active'],
        ['B active'],
        ['B still active'],
        ['B finishing'],
      ]);
    }
  );

  it('forwards the preparation run identity to each hook', async () => {
    const first = vi.fn<ClusterPreOpenHook>(async () => {});
    const second = vi.fn<ClusterPreOpenHook>(async () => {});
    registerClusterPreOpenHook(first);
    registerClusterPreOpenHook(second);

    await runClusterPreOpenHooks({ ...context(), preparationRunId: 123 }, () => {});

    expect(first).toHaveBeenCalledWith(expect.objectContaining({ preparationRunId: 123 }));
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ preparationRunId: 123 }));
  });

  it('ignores progress from a hook that is still running after its run is aborted', async () => {
    const controller = new AbortController();
    let report!: (message: string) => void;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    registerClusterPreOpenHook(({ reportProgress }) => {
      report = reportProgress!;
      report('active');
      return pending;
    });
    const reportProgress = vi.fn();
    const preparation = runClusterPreOpenHooks(
      { ...context(controller.signal), reportProgress },
      () => {}
    );

    controller.abort();
    await expect(preparation).rejects.toMatchObject({ name: 'AbortError' });
    report('late');
    finish();
    await pending;

    expect(reportProgress.mock.calls).toEqual([['active']]);
  });
});
