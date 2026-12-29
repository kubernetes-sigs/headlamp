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
import { FitAddon } from '@xterm/addon-fit';
import type { SearchAddon } from '@xterm/addon-search';
import type { Terminal } from '@xterm/xterm';
import React from 'react';
import { TestContext } from '../../test';
import * as xtermLoader from './loadXterm';
import { LogViewer, LogViewerProps, SearchPopover } from './LogViewer';

rstest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, unknown> = {}) =>
      (key.split('|')[1] || key).replace(/{{\s*(\w+)\s*}}/g, (_, name) => String(values[name])),
  }),
}));

function makeSearchAddon() {
  type Results = { resultIndex: number; resultCount: number };
  const listeners = new Set<(results: Results) => void>();
  const addon = {
    // xterm emits this event synchronously from findNext, including for zero matches.
    findNext: testRunner.fn((term: string) => {
      const resultCount = term === 'Connection' ? 1 : 0;
      listeners.forEach(listener => listener({ resultIndex: resultCount ? 0 : -1, resultCount }));
      return resultCount > 0;
    }),
    onDidChangeResults: (listener: (results: Results) => void) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    clearDecorations: testRunner.fn(),
    clearActiveDecoration: testRunner.fn(),
  };
  return { ref: { current: addon as unknown as SearchAddon }, listeners };
}

describe('SearchPopover', () => {
  it('updates the match count as the query changes without requiring Enter', () => {
    const { ref } = makeSearchAddon();
    render(
      <TestContext>
        <SearchPopover open searchAddonRef={ref} onClose={() => {}} />
      </TestContext>
    );
    const input = screen.getByPlaceholderText('Find');
    fireEvent.change(input, { target: { value: 'Connection' } });
    expect(screen.getByText('1 of 1')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'absent' } });
    expect(screen.getByText('No results')).toBeInTheDocument();
    expect(screen.queryByText('1 of 1')).not.toBeInTheDocument();
  });

  it('keeps only one results listener and disposes it on unmount', () => {
    const { ref, listeners } = makeSearchAddon();
    const { unmount } = render(
      <TestContext>
        <SearchPopover open searchAddonRef={ref} onClose={() => {}} />
      </TestContext>
    );
    const input = screen.getByPlaceholderText('Find');
    for (const value of ['Connection', 'absent', 'Connection']) {
      fireEvent.change(input, { target: { value } });
      expect(listeners.size).toBe(1);
    }
    unmount();
    expect(listeners.size).toBe(0);
  });
});

describe('LogViewer', () => {
  const writeText = testRunner.fn<(text: string) => Promise<void>>().mockResolvedValue();

  beforeEach(async () => {
    testRunner.stubGlobal('navigator', Object.assign(navigator, { clipboard: { writeText } }));
    await xtermLoader.loadXtermWithSearch();
  });

  afterEach(() => {
    testRunner.useRealTimers();
    testRunner.unstubAllGlobals();
    testRunner.restoreAllMocks();
  });

  function viewer(props: Partial<LogViewerProps>) {
    return (
      <TestContext>
        <LogViewer noDialog open logs={[]} onClose={() => {}} {...props} />
      </TestContext>
    );
  }

  /** Copying reads back what the terminal shows. */
  async function expectShown(text: string) {
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
      expect(writeText).toHaveBeenLastCalledWith(text);
    });
  }

  it('renders closed while a caller has no logs yet', () => {
    expect(() => render(viewer({ noDialog: false, open: false, logs: undefined }))).not.toThrow();
  });

  it('shows new lines that a re-render brings in the same array', async () => {
    const logs = ['one\n'];
    const { rerender } = render(viewer({ logs }));
    await expectShown('one\n');

    logs.push('two\n');
    rerender(viewer({ logs }));

    await expectShown('one\ntwo\n');
  });

  it('replaces logs that end without a newline', async () => {
    const { rerender } = render(viewer({ logs: ['old\n', 'unfinished'] }));
    await expectShown('old\nunfinished');

    rerender(viewer({ logs: ['new\n'] }));

    await expectShown('new\n');
  });

  it('lets callers clear a line that ends without a newline', async () => {
    const xtermRef = React.createRef() as React.MutableRefObject<Terminal | null>;
    render(viewer({ xtermRef }));
    xtermRef.current!.write('old\r\nunfinished');
    await expectShown('old\nunfinished');

    xtermRef.current!.clear();
    xtermRef.current!.write('new\r\n');

    await expectShown('new\n');
  });

  it('fits the terminal once the viewer has settled on a size, unless it is hidden', () => {
    testRunner.useFakeTimers();
    let resize = () => {};
    testRunner.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: () => void) {}
        observe(element: Element) {
          if (element.id === 'xterm-container') resize = this.callback;
        }
        unobserve() {}
        disconnect() {}
      }
    );
    const width = testRunner.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const fit = testRunner.spyOn(FitAddon.prototype, 'fit');
    render(viewer({}));
    fit.mockClear();

    // An animated panel reports many sizes on the way to its final one.
    for (let step = 0; step < 5; step++) {
      resize();
      testRunner.advanceTimersByTime(50);
    }
    expect(fit).not.toHaveBeenCalled();
    testRunner.advanceTimersByTime(100);
    expect(fit).toHaveBeenCalledTimes(1);

    width.mockReturnValue(0);
    resize();
    testRunner.advanceTimersByTime(200);
    expect(fit).toHaveBeenCalledTimes(1);
  });

  it('opens search once xterm has loaded', async () => {
    const modules = await xtermLoader.loadXtermWithSearch();
    const loading = Promise.withResolvers<xtermLoader.XtermWithSearchModules>();
    testRunner.spyOn(xtermLoader, 'getLoadedXtermWithSearch').mockReturnValue(null);
    testRunner.spyOn(xtermLoader, 'loadXtermWithSearch').mockReturnValue(loading.promise);
    render(viewer({ logs: ['Connection\n'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    expect(screen.queryByPlaceholderText('Find')).not.toBeInTheDocument();

    await act(async () => loading.resolve(modules));
    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'Connection' } });

    expect(await screen.findByText('1 of 1')).toBeVisible();
  });

  it('tells the user when xterm fails to load', async () => {
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.spyOn(xtermLoader, 'getLoadedXtermWithSearch').mockReturnValue(null);
    testRunner
      .spyOn(xtermLoader, 'loadXtermWithSearch')
      .mockRejectedValue(new Error('chunk failed'));

    render(viewer({}));

    expect(await screen.findByText(/^Failed to load this view/)).toBeVisible();
  });
});
