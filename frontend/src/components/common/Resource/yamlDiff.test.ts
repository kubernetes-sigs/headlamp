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

import { describe, expect, it } from 'vitest';
import {
  buildDiffViewItems,
  computeIntraLineDiff,
  computeLineDiff,
  formatUnifiedPatch,
  mergeTokensWithSegments,
  prepareAnnotatedDiff,
  splitLines,
  tokenizeYamlLine,
} from './yamlDiff';

describe('splitLines', () => {
  it('returns an empty array for empty input', () => {
    expect(splitLines('')).toEqual([]);
  });

  it('strips a single trailing newline and normalizes CRLF', () => {
    expect(splitLines('a: 1\r\nb: 2\r\n')).toEqual(['a: 1', 'b: 2']);
    expect(splitLines('a: 1\nb: 2')).toEqual(['a: 1', 'b: 2']);
  });
});

describe('computeLineDiff', () => {
  it('handles identical inputs as all context lines', () => {
    const lines = computeLineDiff('a: 1\nb: 2\n', 'a: 1\nb: 2\n');
    expect(lines).toEqual([
      { type: 'context', text: 'a: 1', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'context', text: 'b: 2', oldLineNumber: 2, newLineNumber: 2 },
    ]);
  });

  it('handles empty original and non-empty modified', () => {
    const lines = computeLineDiff('', 'a: 1\nb: 2\n');
    expect(lines).toEqual([
      { type: 'add', text: 'a: 1', oldLineNumber: null, newLineNumber: 1 },
      { type: 'add', text: 'b: 2', oldLineNumber: null, newLineNumber: 2 },
    ]);
  });

  it('handles non-empty original and empty modified', () => {
    const lines = computeLineDiff('a: 1\n', '');
    expect(lines).toEqual([
      { type: 'remove', text: 'a: 1', oldLineNumber: 1, newLineNumber: null },
    ]);
  });

  it('produces minimal additions, removals, and context with accurate line numbers', () => {
    const orig = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'spec:',
      '  replicas: 2',
      '  paused: false',
    ].join('\n');
    const mod = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'spec:',
      '  replicas: 5',
      '  revisionHistoryLimit: 10',
      '  paused: false',
    ].join('\n');

    const lines = computeLineDiff(orig, mod);
    expect(lines).toEqual([
      { type: 'context', text: 'apiVersion: apps/v1', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'context', text: 'kind: Deployment', oldLineNumber: 2, newLineNumber: 2 },
      { type: 'context', text: 'spec:', oldLineNumber: 3, newLineNumber: 3 },
      { type: 'remove', text: '  replicas: 2', oldLineNumber: 4, newLineNumber: null },
      { type: 'add', text: '  replicas: 5', oldLineNumber: null, newLineNumber: 4 },
      { type: 'add', text: '  revisionHistoryLimit: 10', oldLineNumber: null, newLineNumber: 5 },
      {
        type: 'context',
        text: '  paused: false',
        oldLineNumber: 5,
        newLineNumber: 6,
        hasNewline: false,
      },
    ]);
  });

  it('handles large diffs via bounded fallback without crashing', () => {
    const a = Array.from({ length: 2200 }, (_, i) => `key${i}: old-${i}`).join('\n');
    const b = Array.from({ length: 2200 }, (_, i) => `key${i}: new-${i}`).join('\n');
    const lines = computeLineDiff(a, b);
    expect(lines.filter(l => l.type === 'remove')).toHaveLength(2200);
    expect(lines.filter(l => l.type === 'add')).toHaveLength(2200);
  });

  it('handles diffs exceeding the JS argument-spread limit without throwing RangeError', () => {
    const count = 70000;
    const a = [
      'header: 1',
      ...Array.from({ length: count }, (_, i) => `old-${i}`),
      'footer: 1',
    ].join('\n');
    const b = [
      'header: 1',
      ...Array.from({ length: count }, (_, i) => `new-${i}`),
      'footer: 1',
    ].join('\n');
    const lines = computeLineDiff(a, b);
    expect(lines).toHaveLength(count * 2 + 2);
    expect(lines[0]).toEqual({
      type: 'context',
      text: 'header: 1',
      oldLineNumber: 1,
      newLineNumber: 1,
    });
    expect(lines[lines.length - 1]).toEqual({
      type: 'context',
      text: 'footer: 1',
      oldLineNumber: count + 2,
      newLineNumber: count + 2,
      hasNewline: false,
    });
  });

  it('preserves final-newline-only changes and last-line splits with hasNewline state', () => {
    expect(computeLineDiff('kind: ConfigMap\n', 'kind: ConfigMap')).toEqual([
      { type: 'remove', text: 'kind: ConfigMap', oldLineNumber: 1, newLineNumber: null },
      {
        type: 'add',
        text: 'kind: ConfigMap',
        oldLineNumber: null,
        newLineNumber: 1,
        hasNewline: false,
      },
    ]);

    expect(computeLineDiff('1\n2', '1\n2\n3')).toEqual([
      { type: 'context', text: '1', oldLineNumber: 1, newLineNumber: 1 },
      { type: 'remove', text: '2', oldLineNumber: 2, newLineNumber: null, hasNewline: false },
      { type: 'add', text: '2', oldLineNumber: null, newLineNumber: 2 },
      { type: 'add', text: '3', oldLineNumber: null, newLineNumber: 3, hasNewline: false },
    ]);
  });
});

describe('computeIntraLineDiff', () => {
  it('highlights changed tokens on similar lines', () => {
    const { oldSegments, newSegments } = computeIntraLineDiff(
      '          image: nginx:1.25.0',
      '          image: nginx:1.26.1'
    );
    expect(oldSegments.some(s => s.changed && s.text.includes('25.0'))).toBe(true);
    expect(newSegments.some(s => s.changed && s.text.includes('26.1'))).toBe(true);
    expect(oldSegments.some(s => !s.changed && s.text.includes('image: nginx'))).toBe(true);
  });

  it('skips intra-line highlights when lines are too dissimilar', () => {
    const { oldSegments, newSegments } = computeIntraLineDiff(
      'replicas: 2',
      'progressDeadlineSeconds: 600'
    );
    expect(oldSegments).toEqual([{ text: 'replicas: 2', changed: false }]);
    expect(newSegments).toEqual([{ text: 'progressDeadlineSeconds: 600', changed: false }]);
  });

  it('preserves full emoji code points instead of splitting surrogate pairs', () => {
    const { oldSegments, newSegments } = computeIntraLineDiff('message: 😀', 'message: 😁');
    expect(oldSegments).toEqual([
      { text: 'message: ', changed: false },
      { text: '😀', changed: true },
    ]);
    expect(newSegments).toEqual([
      { text: 'message: ', changed: false },
      { text: '😁', changed: true },
    ]);
  });
});

describe('buildDiffViewItems', () => {
  const makeLines = (count: number, overrideAt: Record<number, string> = {}) =>
    Array.from({ length: count }, (_, i) => overrideAt[i + 1] ?? `line-${i + 1}: value`).join('\n');

  it('collapses long unchanged sections around changes and allows expanding them', () => {
    const orig = makeLines(25, { 13: '  replicas: 2' });
    const mod = makeLines(25, { 13: '  replicas: 5' });
    const diffLines = computeLineDiff(orig, mod);

    const collapsed = buildDiffViewItems(diffLines, { contextLines: 3 });
    expect(collapsed.stats).toEqual({
      additions: 1,
      deletions: 1,
      changeGroupCount: 1,
    });

    const gaps = collapsed.unifiedItems.filter(item => item.kind === 'gap');
    expect(gaps).toHaveLength(2);
    expect(gaps[0].hiddenCount).toBe(9);
    expect(gaps[1].hiddenCount).toBe(9);

    const expandedOne = buildDiffViewItems(diffLines, {
      contextLines: 3,
      expandedGapIds: new Set([gaps[0].id]),
    });
    expect(expandedOne.unifiedItems.filter(item => item.kind === 'gap')).toHaveLength(1);
    expect(
      expandedOne.unifiedItems.some(
        item => item.kind === 'line' && item.line.text === 'line-1: value'
      )
    ).toBe(true);
  });

  it('merges nearby hunks instead of collapsing a tiny gap', () => {
    const orig = makeLines(15, { 5: '  a: 1', 10: '  b: 1' });
    const mod = makeLines(15, { 5: '  a: 2', 10: '  b: 2' });
    const diffLines = computeLineDiff(orig, mod);

    const model = buildDiffViewItems(diffLines, { contextLines: 3 });
    expect(model.stats.changeGroupCount).toBe(2);
    // Lines 6..9 are only 4 lines between changes (<= 3*2 + 1), so no middle gap is created.
    const gaps = model.unifiedItems.filter(item => item.kind === 'gap');
    expect(gaps.every(g => g.startIndex === 0 || g.endIndex === diffLines.length)).toBe(true);
  });

  it('aligns side-by-side split rows and leaves spacer cells for uneven edits', () => {
    const orig = ['a: 1', 'b: 2', 'c: 3'].join('\n');
    const mod = ['a: 1', 'b: 20', 'b2: 21', 'c: 3'].join('\n');
    const diffLines = computeLineDiff(orig, mod);
    const model = buildDiffViewItems(diffLines, { contextLines: 3 });

    const rows = model.splitItems.filter(item => item.kind === 'row');
    expect(rows).toHaveLength(4);
    expect(rows[1].left?.text).toBe('b: 2');
    expect(rows[1].right?.text).toBe('b: 20');
    expect(rows[2].left).toBeNull();
    expect(rows[2].right?.text).toBe('b2: 21');
  });

  it('expands all lines when expandAll is true', () => {
    const orig = makeLines(20, { 10: '  replicas: 2' });
    const mod = makeLines(20, { 10: '  replicas: 4' });
    const diffLines = computeLineDiff(orig, mod);

    const model = buildDiffViewItems(diffLines, { contextLines: 3, expandAll: true });
    expect(model.unifiedItems.filter(i => i.kind === 'gap')).toHaveLength(0);
    expect(model.splitItems.filter(i => i.kind === 'gap')).toHaveLength(0);
    expect(model.unifiedItems.filter(i => i.kind === 'line')).toHaveLength(21);
  });

  it('bounds multi-hunk gap hunkHeader counts to the next gap instead of EOF', () => {
    const orig = makeLines(30, { 10: '  a: 1', 22: '  b: 1' });
    const mod = makeLines(30, { 10: '  a: 2', 22: '  b: 2' });
    const diffLines = computeLineDiff(orig, mod);

    const model = buildDiffViewItems(diffLines, { contextLines: 2 });
    const gaps = model.unifiedItems.filter(i => i.kind === 'gap');
    expect(gaps).toHaveLength(3);
    // Hunk 1 (lines 8..12 in old/new): 2 before + 1 changed + 2 after = 5 old, 5 new.
    expect(gaps[0].hunkHeader).toBe('@@ -8,5 +8,5 @@');
    // Hunk 2 (lines 20..24 in old/new): 2 before + 1 changed + 2 after = 5 old, 5 new.
    expect(gaps[1].hunkHeader).toBe('@@ -20,5 +20,5 @@');
  });

  it('computes independent old/new start lines when a zero-context hunk starts with additions', () => {
    const orig = ['line-1', 'line-2', 'line-3', 'line-4'].join('\n');
    const mod = ['line-1', 'line-2', 'line-3', 'added-1', 'line-4'].join('\n');
    const diffLines = computeLineDiff(orig, mod);

    const model = buildDiffViewItems(diffLines, { contextLines: 0 });
    const gaps = model.unifiedItems.filter(i => i.kind === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0].hunkHeader).toBe('@@ -4,1 +4,2 @@');
  });

  it('reuses precomputed prepareAnnotatedDiff data identically', () => {
    const orig = makeLines(15, { 8: '  replicas: 1' });
    const mod = makeLines(15, { 8: '  replicas: 2' });
    const diffLines = computeLineDiff(orig, mod);

    const prepared = prepareAnnotatedDiff(diffLines);
    const direct = buildDiffViewItems(diffLines, { contextLines: 2 });
    const reused = buildDiffViewItems(diffLines, { contextLines: 2, prepared });
    expect(reused).toEqual(direct);
  });

  it('propagates missing final-newline state into unified and split diff view items', () => {
    const diffLines = computeLineDiff('kind: ConfigMap\n', 'kind: ConfigMap');
    const model = buildDiffViewItems(diffLines);

    expect(model.stats).toEqual({ additions: 1, deletions: 1, changeGroupCount: 1 });
    expect(model.splitItems).toHaveLength(1);
    const splitRow = model.splitItems[0];
    expect(splitRow.kind).toBe('row');
    if (splitRow.kind === 'row') {
      expect(splitRow.left?.hasNewline).toBeUndefined();
      expect(splitRow.right?.hasNewline).toBe(false);
    }
    const addRow = model.unifiedItems.find(
      item => item.kind === 'line' && item.line.type === 'add'
    );
    expect(addRow?.kind === 'line' ? addRow.line.hasNewline : undefined).toBe(false);
  });
});

describe('tokenizeYamlLine and mergeTokensWithSegments', () => {
  it('tokenizes YAML keys, strings, numbers, booleans, null, list dashes, and comments', () => {
    expect(tokenizeYamlLine('  # comment')).toEqual([
      { text: '  ', tokenType: 'plain' },
      { text: '# comment', tokenType: 'comment' },
    ]);
    expect(tokenizeYamlLine('  replicas: 3 # count')).toEqual([
      { text: '  ', tokenType: 'plain' },
      { text: 'replicas', tokenType: 'key' },
      { text: ':', tokenType: 'punctuation' },
      { text: ' ', tokenType: 'plain' },
      { text: '3', tokenType: 'number' },
      { text: ' ', tokenType: 'plain' },
      { text: '# count', tokenType: 'comment' },
    ]);
    expect(tokenizeYamlLine('  - name: "nginx:1.25"')).toEqual([
      { text: '  ', tokenType: 'plain' },
      { text: '- ', tokenType: 'punctuation' },
      { text: 'name', tokenType: 'key' },
      { text: ':', tokenType: 'punctuation' },
      { text: ' ', tokenType: 'plain' },
      { text: '"nginx:1.25"', tokenType: 'string' },
    ]);
    expect(tokenizeYamlLine('  enabled: true')).toContainEqual({
      text: 'true',
      tokenType: 'boolean',
    });
    expect(tokenizeYamlLine('  empty: null')).toContainEqual({
      text: 'null',
      tokenType: 'null',
    });
  });

  it('merges syntax tokens with intra-line diff segments preserving full text', () => {
    const line = '  image: nginx:1.26';
    const tokens = tokenizeYamlLine(line);
    const { newSegments } = computeIntraLineDiff('  image: nginx:1.25', line);
    const merged = mergeTokensWithSegments(tokens, newSegments);
    expect(merged.map(m => m.text).join('')).toBe(line);
    expect(merged.some(m => m.changed && m.text.includes('26'))).toBe(true);
    expect(merged.some(m => m.tokenType === 'key' && m.text === 'image' && !m.changed)).toBe(true);
  });
});

describe('formatUnifiedPatch', () => {
  it('formats a valid unified diff header and hunks with a trailing newline', () => {
    const patch = formatUnifiedPatch(
      'kind: ConfigMap\ndata:\n  LOG_LEVEL: info\n',
      'kind: ConfigMap\ndata:\n  LOG_LEVEL: debug\n',
      'staging / default / cfg',
      'prod / default / cfg'
    );
    expect(patch).toContain('--- staging / default / cfg');
    expect(patch).toContain('+++ prod / default / cfg');
    expect(patch).toContain('@@ -1,3 +1,3 @@');
    expect(patch).toContain('-  LOG_LEVEL: info');
    expect(patch).toContain('+  LOG_LEVEL: debug');
    expect(patch.endsWith('\n')).toBe(true);
    expect(patch.endsWith('\n\n')).toBe(false);
  });

  it('returns empty string for identical inputs with or without a trailing newline', () => {
    expect(formatUnifiedPatch('a: 1\n', 'a: 1\n')).toBe('');
    expect(formatUnifiedPatch('a: 1', 'a: 1')).toBe('');
  });

  it('marks missing final newlines on removed and added EOF lines', () => {
    const patch = formatUnifiedPatch('a: 1', 'a: 2', 'orig', 'mod');
    expect(patch).toBe(
      [
        '--- orig',
        '+++ mod',
        '@@ -1,1 +1,1 @@',
        '-a: 1',
        '\\ No newline at end of file',
        '+a: 2',
        '\\ No newline at end of file',
        '',
      ].join('\n')
    );
  });

  it('emits patches for EOF newline-only changes', () => {
    expect(formatUnifiedPatch('a: 1\n', 'a: 1', 'orig', 'mod')).toBe(
      [
        '--- orig',
        '+++ mod',
        '@@ -1,1 +1,1 @@',
        '-a: 1',
        '+a: 1',
        '\\ No newline at end of file',
        '',
      ].join('\n')
    );

    expect(formatUnifiedPatch('a: 1', 'a: 1\n', 'orig', 'mod')).toBe(
      [
        '--- orig',
        '+++ mod',
        '@@ -1,1 +1,1 @@',
        '-a: 1',
        '\\ No newline at end of file',
        '+a: 1',
        '',
      ].join('\n')
    );
  });

  it('marks missing final newline on trailing context lines and splits appended EOF lines accurately', () => {
    expect(formatUnifiedPatch('1\n2\n3', '1x\n2\n3', 'orig', 'mod')).toBe(
      [
        '--- orig',
        '+++ mod',
        '@@ -1,3 +1,3 @@',
        '-1',
        '+1x',
        ' 2',
        ' 3',
        '\\ No newline at end of file',
        '',
      ].join('\n')
    );

    expect(formatUnifiedPatch('1\n2', '1\n2\n3', 'orig', 'mod')).toBe(
      [
        '--- orig',
        '+++ mod',
        '@@ -1,2 +1,3 @@',
        ' 1',
        '-2',
        '\\ No newline at end of file',
        '+2',
        '+3',
        '\\ No newline at end of file',
        '',
      ].join('\n')
    );
  });
});
