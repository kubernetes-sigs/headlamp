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

import * as __rstestActual0 from '../../lib/cluster' with { rstest: 'importActual' };
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useHistory } from 'react-router-dom';

import { TestContext } from '../../test';
import { PureAlertNotification } from './AlertNotification';

rstest.mock('../../lib/cluster', () => ({
  ...(__rstestActual0),
  getCluster: () => 'test-cluster',
}));

describe('PureAlertNotification', () => {
  // The suite-wide config fakes Date + setTimeout/clearTimeout; opt setInterval/clearInterval
  // (the health-check poller) in as well for these timing assertions.
  beforeEach(() =>
    testRunner.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
  );
  // Unmount before restoring real timers so the effect's clearInterval runs
  // against the same fake implementation that created the interval.
  afterEach(() => {
    cleanup();
    testRunner.useRealTimers();
  });

  // A failed check backs the poll interval off from 5s to 10s. Once a check
  // succeeds the interval must return to 5s; otherwise it stays elevated for
  // the rest of the session and the banner lingers after recovery (issue #6445).
  it('resets the poll interval back to the base cadence after a recovery', async () => {
    // First check fails (→ next interval 10s), the rest succeed.
    const checkerFunction = testRunner.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({});

    await act(async () => {
      render(
        <TestContext>
          <PureAlertNotification checkerFunction={checkerFunction} />
        </TestContext>
      );
    });

    // t=5s: first tick fails, backoff bumps the next interval to 10s.
    await act(async () => await testRunner.advanceTimersByTimeAsync(5000));
    expect(checkerFunction).toHaveBeenCalledTimes(1);

    // t=15s: second tick (10s later) succeeds and should reset the backoff to 5s.
    await act(async () => await testRunner.advanceTimersByTimeAsync(10000));
    expect(checkerFunction).toHaveBeenCalledTimes(2);

    // t=20s: with the reset, the next tick fires 5s later. Without the reset the
    // interval would still be 10s and this advance would see no new call.
    await act(async () => await testRunner.advanceTimersByTimeAsync(5000));
    expect(checkerFunction).toHaveBeenCalledTimes(3);
  });

  it('keeps polling cadence and backoff across same-cluster navigation and supports retry', async () => {
    const checker = testRunner.fn().mockRejectedValue(new Error('down'));
    render(
      <TestContext urlPrefix="/c" routerMap={{ cluster: 'test-cluster' }}>
        <Navigate to="/c/test-cluster/pods" />
        <PureAlertNotification checkerFunction={checker} />
      </TestContext>
    );

    await act(async () => await testRunner.advanceTimersByTimeAsync(4000));
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
    await act(async () => await testRunner.advanceTimersByTimeAsync(1000));
    expect(checker).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent('down');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => await testRunner.advanceTimersByTimeAsync(9000));
    expect(checker).toHaveBeenCalledTimes(1);
    checker.mockRejectedValueOnce(new Error('still down'));
    await act(async () => await testRunner.advanceTimersByTimeAsync(1000));
    expect(checker).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toHaveTextContent('still down');

    checker.mockResolvedValue({});
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    await act(async () => await testRunner.advanceTimersByTimeAsync(5000));
    expect(checker).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

function Navigate({ to }: { to: string }) {
  const history = useHistory();
  return <button onClick={() => history.push(to)}>Navigate</button>;
}

describe('PureAlertNotification - navigation', () => {
  it('keeps a slow check across same-cluster navigation without restarting polling', async () => {
    const intervalSpy = rs
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(() => 1 as unknown as NodeJS.Timeout);
    try {
      let rejectCheck!: (error: Error) => void;
      const checker = testRunner.fn(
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
      const intervalSpy = rs
        .spyOn(globalThis, 'setInterval')
        .mockImplementation(() => 1 as unknown as NodeJS.Timeout);
      const onlineSpy = testRunner.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
      try {
        let rejectCheck!: (error: Error) => void;
        const checker = testRunner.fn(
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
});
