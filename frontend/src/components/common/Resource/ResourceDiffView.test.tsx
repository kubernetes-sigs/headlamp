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

import '../../../i18n/config';
import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMuiTheme } from '../../../lib/themes';
import { TestContext } from '../../../test';
import ResourceDiffView, { type ResourceDiffViewProps } from './ResourceDiffView';

const lightTheme = createMuiTheme({ name: 'light', base: 'light' });
const darkTheme = createMuiTheme({ name: 'dark', base: 'dark' });

function renderDiffView(props: Partial<ResourceDiffViewProps> = {}, dark = false) {
  const defaultProps: ResourceDiffViewProps = {
    original: [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: web',
      'spec:',
      '  replicas: 2',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: nginx',
      '          image: nginx:1.25.0',
    ].join('\n'),
    modified: [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: web',
      'spec:',
      '  replicas: 5',
      '  revisionHistoryLimit: 10',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: nginx',
      '          image: nginx:1.26.1',
    ].join('\n'),
    originalLabel: 'staging / default / web',
    modifiedLabel: 'prod / default / web',
  };

  return render(
    <TestContext>
      <ThemeProvider theme={dark ? darkTheme : lightTheme}>
        <ResourceDiffView {...defaultProps} {...props} />
      </ThemeProvider>
    </TestContext>
  );
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalScrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'scrollIntoView'
);

describe('ResourceDiffView', () => {
  afterEach(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    }
    if (originalScrollIntoViewDescriptor) {
      Object.defineProperty(
        HTMLElement.prototype,
        'scrollIntoView',
        originalScrollIntoViewDescriptor
      );
    } else {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('renders GitHub-style split diff by default with diffstat and side labels', () => {
    renderDiffView();

    expect(screen.getByText('+3')).toBeInTheDocument();
    expect(screen.getByText('\u22122')).toBeInTheDocument();
    expect(screen.getByText('staging / default / web')).toBeInTheDocument();
    expect(screen.getByText('prod / default / web')).toBeInTheDocument();
    expect(screen.getAllByTestId('diff-split-row').length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId('diff-unified-row')).toHaveLength(0);
  });

  it('provides accessible scoped column headers and hides decorative gutters in split and unified views', () => {
    renderDiffView();

    const splitHeaders = screen.getAllByRole('columnheader');
    expect(splitHeaders.map(h => h.textContent)).toEqual([
      'staging / default / web line number',
      'staging / default / web change',
      'staging / default / web content',
      'prod / default / web line number',
      'prod / default / web change',
      'prod / default / web content',
    ]);
    splitHeaders.forEach(header => expect(header).toHaveAttribute('scope', 'col'));

    const firstRow = screen.getAllByTestId('diff-split-row')[0];
    const cells = firstRow.querySelectorAll('td');
    expect(cells).toHaveLength(6);
    expect(cells[1].querySelector('[aria-hidden="true"]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Unified' }));
    const unifiedHeaders = screen.getAllByRole('columnheader');
    expect(unifiedHeaders.map(h => h.textContent)).toEqual([
      'staging / default / web line number',
      'prod / default / web line number',
      'Line change',
      'Code',
    ]);
    unifiedHeaders.forEach(header => expect(header).toHaveAttribute('scope', 'col'));

    const firstUnifiedRow = screen.getAllByTestId('diff-unified-row')[0];
    const unifiedCells = firstUnifiedRow.querySelectorAll('td');
    expect(unifiedCells).toHaveLength(4);
    expect(unifiedCells[2].querySelector('[aria-hidden="true"]')).toBeInTheDocument();
  });

  it('switches between Split and Unified view modes and supports defaultViewMode unified', () => {
    const { unmount } = renderDiffView();

    fireEvent.click(screen.getByRole('button', { name: 'Unified' }));
    expect(screen.getAllByTestId('diff-unified-row').length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId('diff-split-row')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Split' }));
    expect(screen.getAllByTestId('diff-split-row').length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId('diff-unified-row')).toHaveLength(0);
    unmount();

    renderDiffView({ defaultViewMode: 'unified', collapseUnchanged: false });
    expect(screen.getAllByTestId('diff-unified-row').length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId('diff-split-row')).toHaveLength(0);
  });

  it('collapses long unchanged sections and expands them on click or via Show all lines', () => {
    const makeManifest = (replicas: number) =>
      [
        ...Array.from({ length: 12 }, (_, i) => `header${i + 1}: v${i + 1}`),
        `replicas: ${replicas}`,
        ...Array.from({ length: 12 }, (_, i) => `footer${i + 1}: v${i + 1}`),
      ].join('\n');

    renderDiffView({
      original: makeManifest(2),
      modified: makeManifest(5),
    });

    // 12 lines before and 12 lines after -> 3 context lines visible on each side, 9 collapsed each.
    const expandButtons = screen.getAllByRole('button', { name: /Expand 9 unchanged lines/ });
    expect(expandButtons).toHaveLength(2);
    expect(screen.queryAllByText(/header1\b/)).toHaveLength(0);

    fireEvent.click(expandButtons[0]);
    expect(screen.getAllByText(/header1\b/).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /Expand 9 unchanged lines/ })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Show all lines' }));
    expect(screen.getAllByText(/footer12\b/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Expand/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Collapse unchanged lines' }));
    expect(screen.getAllByRole('button', { name: /Expand 9 unchanged lines/ })).toHaveLength(2);
  });

  it('steps through change hunks using Next change and Previous change', () => {
    const makeManifest = (first: number, second: number) =>
      [
        `top: ${first}`,
        ...Array.from({ length: 12 }, (_, i) => `mid${i + 1}: same`),
        `bottom: ${second}`,
      ].join('\n');

    renderDiffView({
      original: makeManifest(1, 10),
      modified: makeManifest(2, 20),
    });

    expect(screen.getByText('1/2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next change' }));
    expect(screen.getByText('2/2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next change' }));
    expect(screen.getByText('1/2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous change' }));
    expect(screen.getByText('2/2')).toBeInTheDocument();
  });

  it('searches inside the diff, highlights matches, supports keyboard navigation, and closes cleanly', () => {
    const makeManifest = (replicas: number) =>
      [
        'hiddenTopTarget: needle-in-haystack',
        ...Array.from({ length: 12 }, (_, i) => `pad${i + 1}: same`),
        `replicas: ${replicas}`,
        'footerTarget: needle-in-haystack',
      ].join('\n');

    renderDiffView({
      original: makeManifest(1),
      modified: makeManifest(2),
    });

    expect(screen.queryAllByText(/hiddenTopTarget/)).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Search in diff' }));
    const input = screen.getByLabelText('Find in diff');
    fireEvent.change(input, { target: { value: 'needle-in-haystack' } });

    expect(screen.getAllByText(/hiddenTopTarget/).length).toBeGreaterThan(0);
    expect(screen.getByText('1 of 2')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('2 of 2')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(screen.getByText('1 of 2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(screen.getByText('1 of 2')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'does-not-exist' } });
    expect(screen.getByText('No matches')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByLabelText('Find in diff')).not.toBeInTheDocument();
  });

  it('scrolls to the first matching row when searching in a non-virtualized overflowing diff', async () => {
    const scrollIntoViewMock = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoViewMock,
    });

    const count = 100;
    const orig = Array.from({ length: count }, (_, i) => `key${i}: old-${i}`).join('\n');
    const mod = Array.from({ length: count }, (_, i) =>
      i === 89 ? 'key89: offscreen-target' : `key${i}: new-${i}`
    ).join('\n');

    renderDiffView({ original: orig, modified: mod, maxHeight: '480px' });
    expect(screen.getAllByTestId('diff-split-row')).toHaveLength(count);

    fireEvent.click(screen.getByRole('button', { name: 'Search in diff' }));
    fireEvent.change(screen.getByLabelText('Find in diff'), {
      target: { value: 'offscreen-target' },
    });

    expect(screen.getByText('1 of 1')).toBeInTheDocument();
    await waitFor(() => expect(scrollIntoViewMock).toHaveBeenCalled());
    const scrolledRow =
      scrollIntoViewMock.mock.contexts[scrollIntoViewMock.mock.contexts.length - 1];
    expect(scrolledRow).toHaveTextContent('offscreen-target');
    expect(scrollIntoViewMock).toHaveBeenLastCalledWith({ block: 'nearest' });
  });

  it('virtualizes large split and unified diffs while retaining full search and patch copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const count = 600;
    const orig = Array.from({ length: count }, (_, i) => `key${i}: old-${i}`).join('\n');
    const mod = Array.from({ length: count }, (_, i) =>
      i === 550 ? 'key550: special-target' : `key${i}: new-${i}`
    ).join('\n');

    renderDiffView({ original: orig, modified: mod });

    expect(screen.getByText('+600')).toBeInTheDocument();
    expect(screen.getByText('\u2212600')).toBeInTheDocument();

    // Split view virtualizes DOM rows instead of mounting all 600 rows synchronously.
    const initialSplitRows = screen.getAllByTestId('diff-split-row');
    expect(initialSplitRows.length).toBeLessThan(100);
    expect(screen.getByRole('table', { name: 'Resource YAML diff' })).toHaveAttribute(
      'aria-rowcount',
      String(count + 1)
    );

    // Search searches the full model and jumps into view for off-screen matches.
    fireEvent.click(screen.getByRole('button', { name: 'Search in diff' }));
    const searchInput = screen.getByLabelText('Find in diff');
    fireEvent.change(searchInput, { target: { value: 'special-target' } });
    expect(screen.getByText('1 of 1')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('special-target')).toBeInTheDocument());

    // Unified mode also virtualizes its 1,200 rows.
    fireEvent.click(screen.getByRole('button', { name: 'Unified' }));
    expect(screen.getAllByTestId('diff-unified-row').length).toBeLessThan(100);
    const scroller = screen.getByTestId('diff-scroll-container');
    fireEvent.scroll(scroller, { target: { scrollTop: 20000 } });
    expect(screen.getAllByTestId('diff-unified-row').length).toBeLessThan(100);

    // Patch copy still exports the entire unrendered diff.
    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain('-key0: old-0');
    expect(writeText.mock.calls[0][0]).toContain('+key550: special-target');
    expect(writeText.mock.calls[0][0]).toContain('+key599: new-599');
  });

  it('calls onSwapSides when the swap button is clicked', () => {
    const onSwapSides = vi.fn();
    renderDiffView({ onSwapSides });

    fireEvent.click(screen.getByRole('button', { name: 'Swap sides' }));
    expect(onSwapSides).toHaveBeenCalledTimes(1);
  });

  it('toggles line wrapping and copies unified patch to clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    renderDiffView();

    const wrapButton = screen.getByRole('button', { name: 'Wrap lines' });
    expect(wrapButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(wrapButton);
    expect(wrapButton).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toContain('--- staging / default / web');
    expect(writeText.mock.calls[0][0]).toContain('+++ prod / default / web');
    expect(writeText.mock.calls[0][0]).toContain('-  replicas: 2');
    expect(writeText.mock.calls[0][0]).toContain('+  replicas: 5');
    expect(writeText.mock.calls[0][0].endsWith('\n')).toBe(true);
    expect(screen.getByRole('button', { name: 'Copied!' })).toBeInTheDocument();
  });

  it('handles clipboard rejection quietly without crashing', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
    Object.assign(navigator, { clipboard: { writeText } });

    renderDiffView();
    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'Copy diff' })).toBeInTheDocument();
  });

  it('renders an empty identical state with Show full YAML toggle and supports dark theme', () => {
    renderDiffView(
      {
        original: 'kind: ConfigMap\ndata:\n  key: value\n',
        modified: 'kind: ConfigMap\ndata:\n  key: value\n',
        emptyMessage: 'The objects are identical',
      },
      true
    );

    expect(screen.getByText('+0')).toBeInTheDocument();
    expect(screen.getByText('\u22120')).toBeInTheDocument();
    expect(screen.getByText('The objects are identical')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show full YAML' }));
    expect(screen.getAllByTestId('diff-split-row').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Hide full YAML' }));
    expect(screen.queryAllByTestId('diff-split-row')).toHaveLength(0);
  });

  it('auto-reveals identical YAML while searching and collapses back when search closes', () => {
    renderDiffView({
      original: 'kind: ConfigMap\nmetadata:\n  name: app-config\ndata:\n  MODE: prod\n',
      modified: 'kind: ConfigMap\nmetadata:\n  name: app-config\ndata:\n  MODE: prod\n',
      emptyMessage: 'The objects are identical',
    });

    expect(screen.queryAllByTestId('diff-split-row')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Search in diff' }));
    const input = screen.getByLabelText('Find in diff');
    fireEvent.change(input, { target: { value: 'app-config' } });

    expect(screen.getByText('1 of 1')).toBeInTheDocument();
    expect(screen.getAllByTestId('diff-split-row').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Close search' }));
    expect(screen.queryAllByTestId('diff-split-row')).toHaveLength(0);
  });

  it('resets virtual scroll offset when revealing full YAML after searching near EOF', () => {
    const lines = Array.from({ length: 260 }, (_, index) => `line_${index}: value_${index}`);
    lines[250] = 'eof_sentinel: target';
    const doc = lines.join('\n') + '\n';

    renderDiffView({
      original: doc,
      modified: doc,
      emptyMessage: 'The objects are identical',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Search in diff' }));
    fireEvent.change(screen.getByLabelText('Find in diff'), { target: { value: 'eof_sentinel' } });
    expect(screen.getByText('1 of 1')).toBeInTheDocument();
    expect(screen.getAllByText(/eof_sentinel/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Close search' }));
    expect(screen.queryAllByTestId('diff-split-row')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Show full YAML' }));
    expect(screen.getAllByText(/line_0/).length).toBeGreaterThan(0);
  });

  it('resets virtual scroll offset when collapsing and re-expanding a large changed diff', () => {
    const unchanged = Array.from({ length: 240 }, (_, i) => `line_${i}: value_${i}`);
    const orig = [...unchanged, 'replicas: 2'].join('\n');
    const mod = [...unchanged, 'replicas: 5'].join('\n');

    renderDiffView({ original: orig, modified: mod });

    expect(screen.getByRole('button', { name: /Expand 237 unchanged lines/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show all lines' }));
    expect(screen.getAllByText(/line_0\b/).length).toBeGreaterThan(0);

    const scroller = screen.getByTestId('diff-scroll-container');
    fireEvent.scroll(scroller, { target: { scrollTop: 5000 } });
    expect(screen.queryAllByText(/line_0\b/)).toHaveLength(0);
    expect(scroller.scrollTop).toBe(5000);

    fireEvent.click(screen.getByRole('button', { name: 'Collapse unchanged lines' }));
    expect(screen.getByRole('button', { name: /Expand 237 unchanged lines/ })).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Show all lines' }));
    expect(screen.getAllByText(/line_0\b/).length).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(0);
  });

  it('renders changes and Unicode emoji tokens properly under dark theme', () => {
    renderDiffView(
      {
        original: 'message: 😀',
        modified: 'message: 😁',
      },
      true
    );
    expect(screen.getAllByTestId('diff-split-row').length).toBeGreaterThan(0);
    expect(screen.getByText('😀')).toBeInTheDocument();
    expect(screen.getByText('😁')).toBeInTheDocument();
  });

  it('displays final-newline-only differences and exports an EOF-aware patch via Copy diff', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={lightTheme}>
          <ResourceDiffView
            original={'kind: ConfigMap\n'}
            modified="kind: ConfigMap"
            originalLabel="orig"
            modifiedLabel="mod"
            emptyMessage="No differences to display"
          />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByText('No differences to display')).not.toBeInTheDocument();
    expect(screen.getByText('+1')).toBeInTheDocument();
    expect(screen.getByText('\u22121')).toBeInTheDocument();
    expect(screen.getAllByText('No newline at end of file')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Copy diff' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0][0]).toBe(
      [
        '--- orig',
        '+++ mod',
        '@@ -1,1 +1,1 @@',
        '-kind: ConfigMap',
        '+kind: ConfigMap',
        '\\ No newline at end of file',
        '',
      ].join('\n')
    );

    fireEvent.click(screen.getByRole('button', { name: 'Unified' }));
    expect(screen.getAllByTestId('diff-unified-row')).toHaveLength(2);
    expect(screen.getAllByText('No newline at end of file')).toHaveLength(1);

    rerender(
      <TestContext>
        <ThemeProvider theme={lightTheme}>
          <ResourceDiffView
            original="kind: ConfigMap"
            modified={'kind: ConfigMap\n'}
            originalLabel="orig"
            modifiedLabel="mod"
            emptyMessage="No differences to display"
          />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getAllByText('No newline at end of file')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Copy diff|Copied!/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls[1][0]).toBe(
      [
        '--- orig',
        '+++ mod',
        '@@ -1,1 +1,1 @@',
        '-kind: ConfigMap',
        '\\ No newline at end of file',
        '+kind: ConfigMap',
        '',
      ].join('\n')
    );
  });
});
