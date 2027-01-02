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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Terminal } from '@xterm/xterm';
import React from 'react';
import { TestContext } from '../../test';
import * as xtermLoader from '../common/loadXterm';
import { PodLogViewer } from './Details';
import { ANSI_BLUE, ANSI_RESET } from './jsonHandling';

vi.mock('../../lib/k8s', () => ({}));
vi.mock('../../lib/k8s/pod', () => ({ default: vi.fn(), __esModule: true }));
vi.mock('../../lib/k8s/cluster', () => ({}));

const logPreferences = new Map<string, unknown>();
vi.mock('../globalSearch/useLocalStorageState', () => ({
  useLocalStorageState: (key: string, defaultValue: unknown) => [
    logPreferences.get(key) ?? defaultValue,
    vi.fn(),
  ],
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn().mockImplementation(function () {
    return {
      open: vi.fn(),
      clear: vi.fn(),
      write: vi.fn(),
      focus: vi.fn(),
      onData: vi.fn(),
      onResize: vi.fn(),
      attachCustomKeyEventHandler: vi.fn(),
      dispose: vi.fn(),
      loadAddon: vi.fn(),
    };
  }),
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn().mockImplementation(function () {
    return {
      fit: vi.fn(),
      activate: vi.fn(),
    };
  }),
}));

function makeMockPod(getLogs: (...args: any[]) => any) {
  return {
    metadata: { name: 'test-pod', namespace: 'default', uid: 'pod-uid-123' },
    spec: {
      containers: [{ name: 'nginx' }, { name: 'sidecar' }],
      initContainers: [],
      ephemeralContainers: [],
    },
    status: {
      containerStatuses: [{ name: 'nginx', state: { running: {} }, restartCount: 0 }],
    },
    getName: () => 'test-pod',
    getLogs,
  } as any;
}

describe('PodLogViewer', () => {
  it('filters and colorizes the first batch when it arrives before xterm loads', async () => {
    const modules = await xtermLoader.loadXtermWithSearch();
    const loading = Promise.withResolvers<xtermLoader.XtermWithSearchModules>();
    vi.spyOn(xtermLoader, 'getLoadedXtermWithSearch').mockReturnValue(null);
    const loadTerminal = vi
      .spyOn(xtermLoader, 'loadXtermWithSearch')
      .mockReturnValue(loading.promise);
    logPreferences.set('headlamp.logs.severityFilter', ['error']);
    logPreferences.set('headlamp.logs.prettifyLogs', true);
    vi.mocked(Terminal).mockClear();

    try {
      const getLogs = vi.fn<
        (
          container: string,
          onLogs: (batch: { logs: string[]; hasJsonLogs: boolean }) => void
        ) => () => void
      >(() => () => {});
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer open item={makeMockPod(getLogs)} onClose={() => {}} />
        </TestContext>
      );

      expect(loadTerminal).toHaveBeenCalled();
      act(() => {
        getLogs.mock.calls[0][1]({
          logs: [
            '{\n  "level": "info",\n  "message": "hide me"\n}\n',
            '{\n  "level": "error",\n  "message": "keep me"\n}\n',
          ],
          hasJsonLogs: true,
        });
      });
      expect(Terminal).not.toHaveBeenCalled();

      await act(async () => loading.resolve(modules));

      const { write } = vi.mocked(Terminal).mock.results[0].value;
      const written = write.mock.calls.flat().join('');
      expect(written).toContain(`${ANSI_BLUE}"message"${ANSI_RESET}:`);
      expect(written.match(/keep me/g)).toHaveLength(1);
      expect(written).not.toContain('hide me');
    } finally {
      logPreferences.clear();
      vi.restoreAllMocks();
    }
  });

  describe('terminal content', () => {
    const getLogs = vi.fn<
      (
        container: string,
        onLogs: (batch: { logs: string[]; hasJsonLogs: boolean }) => void,
        options: { onReconnectStop: () => void }
      ) => () => void
    >(() => () => {});
    const pod = makeMockPod(getLogs);

    beforeEach(async () => {
      await xtermLoader.loadXtermWithSearch();
      vi.mocked(Terminal).mockClear();
      getLogs.mockClear();
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      logPreferences.clear();
    });

    function viewer() {
      return (
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer open item={pod} onClose={() => {}} />
        </TestContext>
      );
    }

    function deliver(logs: string[]) {
      act(() => {
        getLogs.mock.lastCall![1]({ logs, hasJsonLogs: false });
        vi.advanceTimersByTime(1000);
      });
    }

    /** Everything written since the terminal was last reset. */
    function shown() {
      const { write } = vi.mocked(Terminal).mock.results[0].value;
      return write.mock.calls.flat().join('').split('\x1bc').pop();
    }

    it('appends each completed line while following without replaying earlier lines', () => {
      render(viewer());
      const onLogs = getLogs.mock.lastCall![1];
      const logs = ['first\n'];
      act(() => onLogs({ logs, hasJsonLogs: false }));
      expect(shown()).toBe('first\r\n');

      const { write } = vi.mocked(Terminal).mock.results[0].value;
      write.mockClear();
      // A chunk without a newline leaves the array of completed lines unchanged.
      act(() => onLogs({ logs, hasJsonLogs: false }));
      expect(write).not.toHaveBeenCalled();

      logs.push('second\n');
      act(() => onLogs({ logs, hasJsonLogs: false }));
      expect(write.mock.calls).toEqual([['second\r\n']]);
    });

    it('shows the JSON controls when a later line in the same stream contains JSON', () => {
      render(viewer());
      const onLogs = getLogs.mock.lastCall![1];
      const logs = ['starting\n'];
      act(() => onLogs({ logs, hasJsonLogs: false }));
      expect(screen.queryByText('Prettify')).not.toBeInTheDocument();

      logs.push('{"message":"ready"}\n');
      act(() => onLogs({ logs, hasJsonLogs: true }));
      expect(screen.getByText('Prettify')).toBeInTheDocument();
      expect(shown()).toBe('starting\r\n{"message":"ready"}\r\n');
    });

    it('replaces the old lines once Reconnect brings new ones', () => {
      render(viewer());
      const oldLogs = ['old 1\n'];
      deliver(oldLogs);
      oldLogs.push('old 2\n');
      deliver(oldLogs);

      act(() => getLogs.mock.lastCall![2].onReconnectStop());
      fireEvent.click(screen.getByText('Reconnect'));
      expect(shown()).toBe('old 1\r\nold 2\r\n');

      deliver(['new 1\n', 'new 2\n', 'new 3\n']);
      expect(shown()).toBe('new 1\r\nnew 2\r\nnew 3\r\n');
    });

    it('keeps one paused notice below the last line', () => {
      const { rerender } = render(viewer());
      deliver(['one\n']);

      logPreferences.set('headlamp.logs.follow', false);
      rerender(viewer());
      const logs = ['one\n'];
      deliver(logs);
      logs.push('two\n');
      deliver(logs);

      expect(shown()).toMatch(/^one\r\ntwo\r\n\n\nLogs are paused\.[^\n]*\n$/);
    });

    it('filters the lines already shown when the severities change', () => {
      const { rerender } = render(viewer());
      deliver(['INFO one\n', 'ERROR two\n']);

      logPreferences.set('headlamp.logs.severityFilter', ['error']);
      rerender(viewer());

      expect(shown()).toBe('ERROR two\r\n');
    });
  });

  describe('initialContainer', () => {
    it('uses initialContainer when it matches a known container', () => {
      const getLogs = vi.fn(() => () => {});
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer
            open
            item={makeMockPod(getLogs)}
            onClose={() => {}}
            initialContainer="sidecar"
          />
        </TestContext>
      );

      expect(getLogs).toHaveBeenCalledWith('sidecar', expect.any(Function), expect.any(Object));
    });

    it('falls back to default container when initialContainer is invalid', () => {
      const getLogs = vi.fn(() => () => {});
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer
            open
            item={makeMockPod(getLogs)}
            onClose={() => {}}
            initialContainer="nonexistent"
          />
        </TestContext>
      );

      expect(getLogs).toHaveBeenCalledWith('nginx', expect.any(Function), expect.any(Object));
    });

    it('uses default container when initialContainer is not specified', () => {
      const getLogs = vi.fn(() => () => {});
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer open item={makeMockPod(getLogs)} onClose={() => {}} />
        </TestContext>
      );

      expect(getLogs).toHaveBeenCalledWith('nginx', expect.any(Function), expect.any(Object));
    });
  });

  describe('Previous toggle', () => {
    function makePodWithInitContainer(initRestartCount: number) {
      const pod = makeMockPod(vi.fn(() => () => {}));
      pod.spec.initContainers = [{ name: 'init-db' }];
      pod.status.initContainerStatuses = [
        {
          name: 'init-db',
          state: { waiting: { reason: 'CrashLoopBackOff' } },
          restartCount: initRestartCount,
        },
      ];
      return pod;
    }

    function previousSwitch() {
      return document.querySelector('input[name="checkPrevious"]');
    }

    it('is enabled for an init container that has restarted', () => {
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer
            open
            item={makePodWithInitContainer(3)}
            onClose={() => {}}
            initialContainer="init-db"
          />
        </TestContext>
      );

      expect(previousSwitch()).toBeEnabled();
    });

    it('stays disabled for an init container that has not restarted', () => {
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer
            open
            item={makePodWithInitContainer(0)}
            onClose={() => {}}
            initialContainer="init-db"
          />
        </TestContext>
      );

      expect(previousSwitch()).toBeDisabled();
    });

    it('turns off when switching to a container that has not restarted', async () => {
      const getLogs = vi.fn(() => () => {});
      const pod = makePodWithInitContainer(3);
      pod.getLogs = getLogs;
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer open item={pod} onClose={() => {}} initialContainer="init-db" />
        </TestContext>
      );

      fireEvent.click(previousSwitch()!);
      expect(previousSwitch()).toBeChecked();

      // Pick "nginx" (no restarts) in the container picker
      fireEvent.mouseDown(screen.getByRole('combobox', { name: /Container/ }));
      fireEvent.click(await screen.findByRole('option', { name: 'nginx' }));

      await waitFor(() => expect(previousSwitch()).not.toBeChecked());
      expect(previousSwitch()).toBeDisabled();
      expect(getLogs).toHaveBeenLastCalledWith(
        'nginx',
        expect.any(Function),
        expect.objectContaining({ showPrevious: false })
      );
    });
  });

  describe('Since window', () => {
    function renderViewer(getLogs: (...args: any[]) => any) {
      render(
        <TestContext routerMap={{ namespace: 'default', name: 'test-pod' }}>
          <PodLogViewer open item={makeMockPod(getLogs)} onClose={() => {}} />
        </TestContext>
      );
    }

    async function selectSince(label: string) {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: /Since/ }));
      fireEvent.click(await screen.findByRole('option', { name: label }));
    }

    function lastOptions(getLogs: any) {
      return getLogs.mock.calls[getLogs.mock.calls.length - 1][2];
    }

    it('cancels the previous request and refetches with the selected window', async () => {
      const cancel = vi.fn();
      const getLogs = vi.fn(() => cancel);
      renderViewer(getLogs);
      expect(lastOptions(getLogs).sinceSeconds).toBeUndefined();

      await selectSince('Last 15 minutes');

      await waitFor(() => expect(lastOptions(getLogs).sinceSeconds).toBe(900));
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(getLogs).toHaveBeenCalledTimes(2);
    });

    it('refetches without sinceSeconds when switching back to All time', async () => {
      const getLogs = vi.fn(() => () => {});
      renderViewer(getLogs);

      await selectSince('Last 15 minutes');
      await waitFor(() => expect(lastOptions(getLogs).sinceSeconds).toBe(900));

      await selectSince('All time');
      await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(3));
      expect(lastOptions(getLogs).sinceSeconds).toBeUndefined();
    });

    it('Reconnect uses the selected window and a later change cancels the reconnected stream', async () => {
      const cancels: Array<ReturnType<typeof vi.fn>> = [];
      const getLogs = vi.fn(() => {
        const cancel = vi.fn();
        cancels.push(cancel);
        return cancel;
      });
      renderViewer(getLogs);

      await selectSince('Last 15 minutes');
      await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(2));

      act(() => {
        lastOptions(getLogs).onReconnectStop();
      });
      fireEvent.click(await screen.findByText('Reconnect'));

      expect(getLogs).toHaveBeenCalledTimes(3);
      expect(lastOptions(getLogs).sinceSeconds).toBe(900);
      // Reconnect cancels the stream that was active before it.
      expect(cancels[1]).toHaveBeenCalledTimes(1);
      expect(cancels[2]).not.toHaveBeenCalled();

      await selectSince('Last 5 minutes');

      await waitFor(() => expect(getLogs).toHaveBeenCalledTimes(4));
      expect(cancels[2]).toHaveBeenCalledTimes(1);
      expect(lastOptions(getLogs).sinceSeconds).toBe(300);
    });

    it('does not restore logs queued for a previous window after switching Since', () => {
      vi.useFakeTimers();
      logPreferences.set('headlamp.logs.follow', false);
      try {
        const emitters: Array<(batch: { logs: string[]; hasJsonLogs: boolean }) => void> = [];
        const getLogs = vi.fn((_container: string, onLogs: any) => {
          emitters.push(onLogs);
          return () => {};
        });
        renderViewer(getLogs);

        // The first batch is applied right away, the second one waits in the 500 ms debounce.
        act(() => {
          emitters[0]({ logs: ['old line 1\n'], hasJsonLogs: false });
          emitters[0]({ logs: ['old line 1\n', 'old line 2\n'], hasJsonLogs: false });
        });

        // Switch to a window that returns no logs before the debounce fires.
        fireEvent.mouseDown(screen.getByRole('combobox', { name: /Since/ }));
        fireEvent.click(screen.getByRole('option', { name: 'Last 5 minutes' }));
        expect(getLogs).toHaveBeenCalledTimes(2);

        const terminals = vi.mocked(Terminal).mock.results.map(result => result.value);
        terminals.forEach(terminal => terminal.write.mockClear());

        act(() => {
          vi.advanceTimersByTime(1500);
        });

        terminals.forEach(terminal => expect(terminal.write).not.toHaveBeenCalled());
      } finally {
        logPreferences.clear();
        vi.useRealTimers();
      }
    });
  });
});
