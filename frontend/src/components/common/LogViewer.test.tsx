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
import { Terminal } from '@xterm/xterm';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import * as xtermLoader from './loadXterm';
import { LogViewer, LogViewerProps, SearchPopover } from './LogViewer';

vi.mock('react-i18next', () => ({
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
    findNext: vi.fn((term: string) => {
      const resultCount = term === 'Connection' ? 1 : 0;
      listeners.forEach(listener => listener({ resultIndex: resultCount ? 0 : -1, resultCount }));
      return resultCount > 0;
    }),
    onDidChangeResults: (listener: (results: Results) => void) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    clearDecorations: vi.fn(),
    clearActiveDecoration: vi.fn(),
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

  it('supports Enter, Shift+Enter, option toggles, invalid regex, and close', () => {
    const { ref } = makeSearchAddon();
    const onClose = vi.fn();
    const addon = ref.current as any;
    addon.findPrevious = vi.fn();
    addon.findNext.mockImplementation((term: string, opts?: any) => {
      if (opts?.regex && term === '[invalid') {
        throw new Error('Invalid regex');
      }
      return false;
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <TestContext>
        <SearchPopover open searchAddonRef={ref} onClose={onClose} />
      </TestContext>
    );

    const input = screen.getByPlaceholderText('Find');
    fireEvent.change(input, { target: { value: 'hello' } });
    addon.findNext.mockClear();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(addon.findNext).toHaveBeenCalledTimes(1);
    expect(addon.findNext).toHaveBeenCalledWith('hello', expect.any(Object));

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(addon.findPrevious).toHaveBeenCalledWith('hello', expect.any(Object));

    // Toggle Match case, Match whole word, Use regular expression
    fireEvent.click(screen.getByRole('button', { name: 'Match case' }));
    expect(addon.findNext).toHaveBeenLastCalledWith(
      'hello',
      expect.objectContaining({ caseSensitive: true, wholeWord: false, regex: false })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Match whole word' }));
    expect(addon.findNext).toHaveBeenLastCalledWith(
      'hello',
      expect.objectContaining({ caseSensitive: true, wholeWord: true, regex: false })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Use regular expression' }));

    // Trigger invalid regex catch branch
    fireEvent.change(input, { target: { value: '[invalid' } });
    expect(errorSpy).toHaveBeenCalledWith('Error searching logs: ', expect.any(Error));
    expect(addon.findNext).toHaveBeenLastCalledWith('');

    // Close button
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it('shows Too many matches when searchText is non-empty and searchResult is undefined', () => {
    const addon = {
      findNext: vi.fn(),
      onDidChangeResults: vi.fn(() => ({ dispose: vi.fn() })),
      clearDecorations: vi.fn(),
      clearActiveDecoration: vi.fn(),
    };
    render(
      <TestContext>
        <SearchPopover
          open
          searchAddonRef={{ current: addon as unknown as SearchAddon }}
          onClose={() => {}}
        />
      </TestContext>
    );

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'a' } });
    expect(screen.getByText('Too many matches')).toBeInTheDocument();
  });
});

describe('LogViewer actions and lifecycle', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await xtermLoader.loadXtermWithSearch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders logs in noDialog mode, updates logs, and cleans up on unmount', () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const openSpy = vi.spyOn(Terminal.prototype, 'open');
    const writeSpy = vi.spyOn(Terminal.prototype, 'write');
    const disposeSpy = vi.spyOn(Terminal.prototype, 'dispose');
    const fitSpy = vi.spyOn(FitAddon.prototype, 'fit');
    let keyHandler: ((arg: any) => boolean) | undefined;
    vi.spyOn(Terminal.prototype, 'attachCustomKeyEventHandler').mockImplementation(fn => {
      keyHandler = fn;
    });
    const getSelectionSpy = vi.spyOn(Terminal.prototype, 'getSelection');

    const { rerender, unmount } = render(
      <TestContext>
        <LogViewer
          open
          noDialog
          logs={['line 1\n', 'line 2\n']}
          onClose={vi.fn()}
          topActions={[<span key="custom">Top Action</span>]}
        />
      </TestContext>
    );

    expect(screen.getByText('Top Action')).toBeInTheDocument();
    expect(openSpy).toHaveBeenCalled();
    expect(fitSpy).toHaveBeenCalled();
    expect(writeSpy).toHaveBeenCalledWith('line 1\r\nline 2\r\n');

    // Updating logs updates the terminal output
    rerender(
      <TestContext>
        <LogViewer open noDialog logs={['line 3\n']} onClose={vi.fn()} />
      </TestContext>
    );
    expect(writeSpy).toHaveBeenCalledWith('\x1bc');
    expect(writeSpy).toHaveBeenCalledWith('line 3\r\n');

    // Custom key event handler for Ctrl+C / Ctrl+V
    getSelectionSpy.mockReturnValueOnce('selected').mockReturnValueOnce('');
    expect(keyHandler!({ ctrlKey: true, code: 'KeyC', type: 'keydown' })).toBe(false);
    expect(keyHandler!({ ctrlKey: true, code: 'KeyC', type: 'keydown' })).toBe(true);
    expect(keyHandler!({ ctrlKey: true, code: 'KeyV', type: 'keydown' })).toBe(false);

    unmount();
    expect(disposeSpy).toHaveBeenCalled();
  });

  it('handles Clear, Find, Reconnect, Download, and Copy to clipboard actions', async () => {
    const writeSpy = vi.spyOn(Terminal.prototype, 'write');
    const onReconnect = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:mock-url');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });

    render(
      <TestContext>
        <LogViewer
          open
          noDialog
          logs={['first line\n', 'second line']}
          onClose={vi.fn()}
          showReconnectButton
          handleReconnect={onReconnect}
          downloadName="pod-logs"
        />
      </TestContext>
    );

    // Reconnect
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(onReconnect).toHaveBeenCalled();

    // Copy success (before Clear wipes the terminal buffer)
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
      expect(writeText).toHaveBeenLastCalledWith('first line\nsecond line');
    });
    expect((await screen.findAllByText('Copied to clipboard')).length).toBeGreaterThan(0);

    // Clear
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(writeSpy).toHaveBeenCalledWith('\x1bc');

    // Download
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(createObjectURL).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');

    // Find toggles SearchPopover
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    expect(screen.getByPlaceholderText('Find')).toBeInTheDocument();
  });

  it('shows error snackbar when clipboard is unavailable or writeText fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });

    const { rerender } = render(
      <TestContext>
        <LogViewer open noDialog logs={['hello']} onClose={vi.fn()} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
    expect(await screen.findByText(/Clipboard is not available/)).toBeInTheDocument();

    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    rerender(
      <TestContext>
        <LogViewer open noDialog logs={['hello']} onClose={vi.fn()} />
      </TestContext>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Copy to clipboard' }));
    expect(await screen.findByText('Failed to copy to clipboard')).toBeInTheDocument();

    errorSpy.mockRestore();
  });

  it('renders inside Dialog and exposes external xtermRef without overwriting logs', () => {
    const writeSpy = vi.spyOn(Terminal.prototype, 'write');
    const externalRef =
      React.createRef<Terminal | null>() as React.MutableRefObject<Terminal | null>;
    const { rerender } = render(
      <TestContext>
        <LogViewer
          open
          title="Pod Logs"
          logs={['initial']}
          xtermRef={externalRef}
          onClose={vi.fn()}
        />
      </TestContext>
    );

    expect(screen.getByText('Pod Logs')).toBeInTheDocument();
    const initialRef = externalRef.current;
    expect(initialRef).toBeInstanceOf(Terminal);

    const callsAfterMount = writeSpy.mock.calls.length;
    rerender(
      <TestContext>
        <LogViewer
          open
          title="Pod Logs"
          logs={['updated']}
          xtermRef={externalRef}
          onClose={vi.fn()}
        />
      </TestContext>
    );
    expect(externalRef.current).toBe(initialRef);
    expect(writeSpy).toHaveBeenCalledTimes(callsAfterMount);
  });
});

describe('LogViewer', () => {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();

  beforeEach(async () => {
    vi.stubGlobal('navigator', Object.assign(navigator, { clipboard: { writeText } }));
    await xtermLoader.loadXtermWithSearch();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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
    vi.useFakeTimers();
    let resize = () => {};
    vi.stubGlobal(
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
    const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const fit = vi.spyOn(FitAddon.prototype, 'fit');
    render(viewer({}));
    fit.mockClear();

    // An animated panel reports many sizes on the way to its final one.
    for (let step = 0; step < 5; step++) {
      resize();
      vi.advanceTimersByTime(50);
    }
    expect(fit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(fit).toHaveBeenCalledTimes(1);

    width.mockReturnValue(0);
    resize();
    vi.advanceTimersByTime(200);
    expect(fit).toHaveBeenCalledTimes(1);
  });

  it('opens search once xterm has loaded', async () => {
    const modules = await xtermLoader.loadXtermWithSearch();
    const loading = Promise.withResolvers<xtermLoader.XtermWithSearchModules>();
    vi.spyOn(xtermLoader, 'getLoadedXtermWithSearch').mockReturnValue(null);
    vi.spyOn(xtermLoader, 'loadXtermWithSearch').mockReturnValue(loading.promise);
    render(viewer({ logs: ['Connection\n'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    expect(screen.queryByPlaceholderText('Find')).not.toBeInTheDocument();

    await act(async () => loading.resolve(modules));
    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'Connection' } });

    expect(await screen.findByText('1 of 1')).toBeVisible();
  });

  it('tells the user when xterm fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(xtermLoader, 'getLoadedXtermWithSearch').mockReturnValue(null);
    vi.spyOn(xtermLoader, 'loadXtermWithSearch').mockRejectedValue(new Error('chunk failed'));

    render(viewer({}));

    expect(await screen.findByText(/^Failed to load this view/)).toBeVisible();
  });
});
