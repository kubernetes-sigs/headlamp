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

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useHistory } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as clusterLib from '../../lib/cluster';
import * as clusterApi from '../../lib/k8s/api/v1/clusterApi';
import {
  getClusterIdentityGeneration,
  IDENTITY_RESET_EVENT,
  queryClient,
} from '../../lib/queryClient';
import { setConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import AlertNotification, { PureAlertNotification } from './AlertNotification';

vi.mock('../../lib/cluster', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/cluster')>()),
  getCluster: () => 'test-cluster',
  getSelectedClusters: vi.fn(() => ['test-cluster']),
}));

describe('PureAlertNotification', () => {
  // The suite-wide config fakes Date + setTimeout/clearTimeout; opt setInterval/clearInterval
  // (the health-check poller) in as well for these timing assertions.
  beforeEach(() =>
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
  );
  // Unmount before restoring real timers so the effect's clearInterval runs
  // against the same fake implementation that created the interval.
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // A failed check backs the poll interval off from 5s to 10s. Once a check
  // succeeds the interval must return to 5s; otherwise it stays elevated for
  // the rest of the session and the banner lingers after recovery (issue #6445).
  it('resets the poll interval back to the base cadence after a recovery', async () => {
    // First check fails (→ next interval 10s), the rest succeed.
    const checkerFunction = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({});

    await act(async () => {
      render(
        <TestContext>
          <PureAlertNotification checkerFunction={checkerFunction} />
        </TestContext>
      );
    });

    // t=5s: first tick fails, backoff bumps the next interval to 10s.
    await act(async () => await vi.advanceTimersByTimeAsync(5000));
    expect(checkerFunction).toHaveBeenCalledTimes(1);

    // t=15s: second tick (10s later) succeeds and should reset the backoff to 5s.
    await act(async () => await vi.advanceTimersByTimeAsync(10000));
    expect(checkerFunction).toHaveBeenCalledTimes(2);

    // t=20s: with the reset, the next tick fires 5s later. Without the reset the
    // interval would still be 10s and this advance would see no new call.
    await act(async () => await vi.advanceTimersByTimeAsync(5000));
    expect(checkerFunction).toHaveBeenCalledTimes(3);
  });

  it('keeps polling cadence and backoff across same-cluster navigation and supports retry', async () => {
    const checker = vi.fn().mockRejectedValue(new Error('down'));
    render(
      <TestContext urlPrefix="/c" routerMap={{ cluster: 'test-cluster' }}>
        <Navigate to="/c/test-cluster/pods" />
        <PureAlertNotification checkerFunction={checker} />
      </TestContext>
    );

    await act(async () => await vi.advanceTimersByTimeAsync(4000));
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
    await act(async () => await vi.advanceTimersByTimeAsync(1000));
    expect(checker).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent('down');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => await vi.advanceTimersByTimeAsync(9000));
    expect(checker).toHaveBeenCalledTimes(1);
    checker.mockRejectedValueOnce(new Error('still down'));
    await act(async () => await vi.advanceTimersByTimeAsync(1000));
    expect(checker).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent('still down');

    checker.mockResolvedValue({});
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await act(async () => await vi.advanceTimersByTimeAsync(5000));
    expect(checker).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('calls onRetry when the user clicks Try Again instead of falling back to background checker', async () => {
    const checkerFunction = vi.fn().mockRejectedValue(new Error('exec paused'));
    const onRetry = vi.fn().mockResolvedValue({});

    await act(async () => {
      render(
        <TestContext>
          <PureAlertNotification checkerFunction={checkerFunction} onRetry={onRetry} />
        </TestContext>
      );
    });

    await act(async () => await vi.advanceTimersByTimeAsync(5000));
    expect(checkerFunction).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();

    const tryAgainButton = screen.getByRole('button', { name: 'Try Again' });
    await act(async () => {
      fireEvent.click(tryAgainButton);
      await Promise.resolve();
    });

    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(checkerFunction).toHaveBeenCalledTimes(1);
  });

  it('clears the error banner immediately when headlamp-credentials-changed fires for the active cluster', async () => {
    const checkerFunction = vi.fn().mockRejectedValue(new Error('exec paused'));

    await act(async () => {
      render(
        <TestContext>
          <PureAlertNotification checkerFunction={checkerFunction} />
        </TestContext>
      );
    });

    await act(async () => await vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByRole('alert')).toBeInTheDocument();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('headlamp-credentials-changed', { detail: { cluster: 'other-cluster' } })
      );
    });
    expect(screen.getByRole('alert')).toBeInTheDocument();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('headlamp-credentials-changed', { detail: { cluster: 'test-cluster' } })
      );
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

function Navigate({ to }: { to: string }) {
  const history = useHistory();
  return <button onClick={() => history.push(to)}>Navigate</button>;
}

describe('PureAlertNotification - navigation', () => {
  it('keeps a slow check across same-cluster navigation without restarting polling', async () => {
    const intervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(() => 1 as unknown as NodeJS.Timeout);
    try {
      let rejectCheck!: (error: Error) => void;
      const checker = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectCheck = reject;
          })
      );
      render(
        <TestContext urlPrefix="/c" routerMap={{ cluster: 'test-cluster' }}>
          <Navigate to="/c/test-cluster/pods" />
          <PureAlertNotification checkerFunction={checker} />
        </TestContext>
      );

      const intervalCallback = intervalSpy.mock.calls.find(([, delay]) => delay === 5000)?.[0];
      await act(async () => intervalCallback!());
      fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
      expect(intervalSpy).toHaveBeenCalledTimes(1);
      await act(async () => rejectCheck(new Error('slow health failure')));

      expect(screen.getByRole('alert')).toHaveTextContent('slow health failure');
    } finally {
      cleanup();
      intervalSpy.mockRestore();
    }
  });

  it.each(['/c/other-cluster/pods', '/c/test-cluster+other-cluster/pods'])(
    'ignores an interval check after selected clusters change to %s',
    async to => {
      const intervalSpy = vi
        .spyOn(globalThis, 'setInterval')
        .mockImplementation(() => 1 as unknown as NodeJS.Timeout);
      const onlineSpy = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
      try {
        let rejectCheck!: (error: Error) => void;
        const checker = vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectCheck = reject;
            })
        );

        render(
          <MemoryRouter initialEntries={['/c/test-cluster/pods']}>
            <TestContext routerMap={{ cluster: 'test-cluster' }}>
              <Navigate to={to} />
              <PureAlertNotification checkerFunction={checker} />
            </TestContext>
          </MemoryRouter>
        );

        const intervalCallback = intervalSpy.mock.calls.find(([, delay]) => delay === 5000)?.[0];
        expect(intervalCallback).toBeTypeOf('function');
        await act(async () => intervalCallback!());
        expect(checker).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
        await act(async () => rejectCheck(new Error('cluster A is unreachable')));

        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      } finally {
        cleanup();
        onlineSpy.mockRestore();
        intervalSpy.mockRestore();
      }
    }
  );

  it('ignores a pending manual retry settlement after switching clusters and resets the retry guard', async () => {
    const intervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(() => 1 as unknown as NodeJS.Timeout);
    const onlineSpy = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
    try {
      let rejectClusterARetry!: (error: Error) => void;
      let resolveClusterBRetry!: () => void;
      let rejectClusterBRetry!: (error: Error) => void;
      const checker = vi
        .fn()
        .mockRejectedValueOnce(new Error('cluster A down'))
        .mockRejectedValueOnce(new Error('cluster B down'));
      const onRetry = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectClusterARetry = reject;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve, reject) => {
              resolveClusterBRetry = resolve;
              rejectClusterBRetry = reject;
            })
        )
        .mockImplementationOnce(() => new Promise<void>(() => {}));

      render(
        <MemoryRouter initialEntries={['/c/cluster-a/pods']}>
          <TestContext routerMap={{ cluster: 'cluster-a' }}>
            <Navigate to="/c/cluster-b/pods" />
            <PureAlertNotification checkerFunction={checker} onRetry={onRetry} />
          </TestContext>
        </MemoryRouter>
      );

      const getIntervalCallback = () =>
        intervalSpy.mock.calls.findLast(([, delay]) => delay === 5000)?.[0];

      await act(async () => getIntervalCallback()!());
      expect(screen.getByRole('alert')).toHaveTextContent('cluster A down');

      // Start cluster A's manual retry, then switch to cluster B before it settles.
      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      expect(onRetry).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // A's late failure must not restore its banner on cluster B.
      await act(async () => rejectClusterARetry(new Error('stale cluster A error')));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // Cluster B reports its own error; retry guard must already be reset so B can retry.
      await act(async () => getIntervalCallback()!());
      expect(screen.getByRole('alert')).toHaveTextContent('cluster B down');

      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      expect(onRetry).toHaveBeenCalledTimes(2);
      await act(async () => resolveClusterBRetry());
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      void rejectClusterBRetry;
    } finally {
      cleanup();
      onlineSpy.mockRestore();
      intervalSpy.mockRestore();
    }
  });

  it('does not let a late cluster A retry resolution clear cluster B error or unlock B retry', async () => {
    const intervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(() => 1 as unknown as NodeJS.Timeout);
    const onlineSpy = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
    try {
      let resolveClusterARetry!: () => void;
      const checker = vi
        .fn()
        .mockRejectedValueOnce(new Error('cluster A down'))
        .mockRejectedValueOnce(new Error('cluster B down'));
      const onRetry = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<void>(resolve => {
              resolveClusterARetry = resolve;
            })
        )
        .mockImplementation(() => new Promise<void>(() => {}));

      render(
        <MemoryRouter initialEntries={['/c/cluster-a/pods']}>
          <TestContext routerMap={{ cluster: 'cluster-a' }}>
            <Navigate to="/c/cluster-b/pods" />
            <PureAlertNotification checkerFunction={checker} onRetry={onRetry} />
          </TestContext>
        </MemoryRouter>
      );

      const getIntervalCallback = () =>
        intervalSpy.mock.calls.findLast(([, delay]) => delay === 5000)?.[0];

      await act(async () => getIntervalCallback()!());
      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      expect(onRetry).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
      await act(async () => getIntervalCallback()!());
      expect(screen.getByRole('alert')).toHaveTextContent('cluster B down');

      // Start cluster B's retry; A's late resolution must neither clear B's banner nor unlock B's guard.
      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      expect(onRetry).toHaveBeenCalledTimes(2);

      await act(async () => resolveClusterARetry());
      expect(screen.getByRole('alert')).toHaveTextContent('cluster B down');

      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      expect(onRetry).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      onlineSpy.mockRestore();
      intervalSpy.mockRestore();
    }
  });
});

describe('AlertNotification - manual recovery', () => {
  const originalClusters = store.getState().config.clusters;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    vi.mocked(clusterLib.getSelectedClusters).mockReturnValue(['test-cluster']);
    queryClient.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    queryClient.clear();
    store.dispatch(setConfig({ clusters: originalClusters }));
  });

  it('resets identity, resources, permissions, namespaces, and reconnects transports after exec retry succeeds', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': {
            name: 'test-cluster',
            auth_type: '',
            meta_data: { hasExecAuth: true },
          } as any,
          'sibling-cluster': {
            name: 'sibling-cluster',
            auth_type: '',
            meta_data: { hasExecAuth: true },
          } as any,
        },
      })
    );

    const seed = (cluster: string) => {
      queryClient.setQueryData(['clusterMe', cluster], { username: 'alice' });
      queryClient.setQueryData(['accessibleNamespaces', cluster], ['team-a']);
      queryClient.setQueryData(['kubeObject', 'v1', 'pods', 'default', cluster], ['pod-a']);
      queryClient.setQueryData(
        ['authVisible', 'get', 'pods', 'v1', '', 'default', 'pod-a', '', cluster],
        { allowed: true }
      );
    };
    seed('test-cluster');
    seed('sibling-cluster');

    const prevGen = getClusterIdentityGeneration('test-cluster');
    const prevSiblingGen = getClusterIdentityGeneration('sibling-cluster');
    const credentialsChanged = vi.fn();
    const identityReset = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialsChanged);
    window.addEventListener(IDENTITY_RESET_EVENT, identityReset);

    const healthSpy = vi
      .spyOn(clusterApi, 'testClusterHealth')
      .mockRejectedValueOnce(new Error('exec paused'))
      .mockRejectedValueOnce(new Error('still paused'))
      .mockResolvedValueOnce(['ok']);

    try {
      await act(async () => {
        render(
          <TestContext>
            <AlertNotification />
          </TestContext>
        );
      });

      await act(async () => await vi.advanceTimersByTimeAsync(5000));
      expect(screen.getByRole('alert')).toHaveTextContent('exec paused');

      // Failed retry must not wipe cached state or dispatch reconnect.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        await Promise.resolve();
      });
      expect(healthSpy).toHaveBeenNthCalledWith(2, undefined, { retryExec: true });
      expect(credentialsChanged).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(['clusterMe', 'test-cluster'])).toEqual({
        username: 'alice',
      });

      // Successful retry resets cached state across sibling clusters and reconnects transports.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        await Promise.resolve();
      });
      expect(healthSpy).toHaveBeenNthCalledWith(3, undefined, { retryExec: true });
      expect(credentialsChanged).toHaveBeenCalledTimes(1);
      expect((credentialsChanged.mock.calls[0][0] as CustomEvent).detail?.cluster).toBeUndefined();
      expect(identityReset).toHaveBeenCalledTimes(1);
      expect(getClusterIdentityGeneration('test-cluster')).not.toBe(prevGen);
      expect(getClusterIdentityGeneration('sibling-cluster')).not.toBe(prevSiblingGen);
      for (const cluster of ['test-cluster', 'sibling-cluster']) {
        expect(queryClient.getQueryData(['clusterMe', cluster])).toBeUndefined();
        expect(queryClient.getQueryData(['accessibleNamespaces', cluster])).toBeUndefined();
        expect(
          queryClient.getQueryData(['kubeObject', 'v1', 'pods', 'default', cluster])
        ).toBeUndefined();
        expect(
          queryClient.getQueryData([
            'authVisible',
            'get',
            'pods',
            'v1',
            '',
            'default',
            'pod-a',
            '',
            cluster,
          ])
        ).toBeUndefined();
      }
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      window.removeEventListener('headlamp-credentials-changed', credentialsChanged);
      window.removeEventListener(IDENTITY_RESET_EVENT, identityReset);
    }
  });

  it('retries exec and resets identity when a non-flagged cluster fails with isExecAuthError', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': {
            name: 'test-cluster',
            auth_type: '',
          } as any,
        },
      })
    );
    queryClient.setQueryData(['clusterMe', 'test-cluster'], { username: 'alice' });
    const credentialsChanged = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialsChanged);

    const execErr = Object.assign(new Error('exec failed'), { isExecAuthError: true });
    const healthSpy = vi
      .spyOn(clusterApi, 'testClusterHealth')
      .mockRejectedValueOnce(execErr)
      .mockResolvedValueOnce(['ok']);

    try {
      await act(async () => {
        render(
          <TestContext>
            <AlertNotification />
          </TestContext>
        );
      });

      await act(async () => await vi.advanceTimersByTimeAsync(5000));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        await Promise.resolve();
      });

      expect(healthSpy).toHaveBeenNthCalledWith(2, undefined, { retryExec: true });
      expect(credentialsChanged).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryData(['clusterMe', 'test-cluster'])).toBeUndefined();
    } finally {
      window.removeEventListener('headlamp-credentials-changed', credentialsChanged);
    }
  });

  it('does not send retryExec or wipe caches on a non-exec cluster transient error', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': {
            name: 'test-cluster',
            auth_type: '',
          } as any,
        },
      })
    );
    queryClient.setQueryData(['clusterMe', 'test-cluster'], { username: 'alice' });
    const credentialsChanged = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialsChanged);

    const healthSpy = vi
      .spyOn(clusterApi, 'testClusterHealth')
      .mockRejectedValueOnce(new Error('temporary 502'))
      .mockResolvedValueOnce(['ok']);

    try {
      await act(async () => {
        render(
          <TestContext>
            <AlertNotification />
          </TestContext>
        );
      });

      await act(async () => await vi.advanceTimersByTimeAsync(5000));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        await Promise.resolve();
      });

      expect(healthSpy).toHaveBeenNthCalledWith(2, undefined);
      expect(credentialsChanged).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(['clusterMe', 'test-cluster'])).toEqual({
        username: 'alice',
      });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      window.removeEventListener('headlamp-credentials-changed', credentialsChanged);
    }
  });

  it('clears exec-error state when switching to a different cluster', async () => {
    const execErr = Object.assign(new Error('exec failed'), { isExecAuthError: true });
    const checker = vi
      .fn()
      .mockRejectedValueOnce(execErr)
      .mockRejectedValueOnce(new Error('cluster b down'));
    const onRetry = vi.fn().mockResolvedValue({});

    await act(async () => {
      render(
        <MemoryRouter initialEntries={['/c/cluster-a/pods']}>
          <TestContext routerMap={{ cluster: 'cluster-a' }}>
            <Navigate to="/c/cluster-b/pods" />
            <PureAlertNotification checkerFunction={checker} onRetry={onRetry} />
          </TestContext>
        </MemoryRouter>
      );
    });

    await act(async () => await vi.advanceTimersByTimeAsync(5000));
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
    await act(async () => await vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByRole('alert')).toHaveTextContent('cluster b down');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
      await Promise.resolve();
    });
    expect(onRetry).toHaveBeenCalledWith({ isExecAuthError: false });
  });
});
