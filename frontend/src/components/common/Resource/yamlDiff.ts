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

export type DiffLineType = 'context' | 'add' | 'remove';

export interface DiffLine {
  type: DiffLineType;
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  /** False when the source file omitted a trailing newline after this line. */
  hasNewline?: boolean;
}

export interface InlineSegment {
  text: string;
  changed: boolean;
}

export interface DiffGap {
  kind: 'gap';
  id: string;
  startIndex: number;
  endIndex: number;
  hiddenCount: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  hunkHeader: string;
  lines: DiffLine[];
}

export interface UnifiedDiffRow {
  kind: 'line';
  index: number;
  line: DiffLine;
  segments?: InlineSegment[];
  changeGroupIndex: number | null;
  isChangeGroupStart: boolean;
}

export interface SplitDiffCell {
  type: DiffLineType;
  text: string;
  lineNumber: number;
  segments?: InlineSegment[];
  /** False when the source file omitted a trailing newline after this line. */
  hasNewline?: boolean;
}

export interface SplitDiffRow {
  kind: 'row';
  index: number;
  left: SplitDiffCell | null;
  right: SplitDiffCell | null;
  changeGroupIndex: number | null;
  isChangeGroupStart: boolean;
}

export type UnifiedViewItem = DiffGap | UnifiedDiffRow;
export type SplitViewItem = DiffGap | SplitDiffRow;

export interface DiffStats {
  additions: number;
  deletions: number;
  changeGroupCount: number;
}

export interface DiffViewModel {
  unifiedItems: UnifiedViewItem[];
  splitItems: SplitViewItem[];
  stats: DiffStats;
}

export type YamlTokenType =
  | 'plain'
  | 'key'
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'comment'
  | 'punctuation';

export interface YamlToken {
  text: string;
  tokenType: YamlTokenType;
}

export interface StyledSegment {
  text: string;
  tokenType: YamlTokenType;
  changed: boolean;
}

/** Splits text into lines after normalizing CRLF/CR and trimming one trailing newline. */
export function splitLines(text: string): string[] {
  if (!text) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmed === '' ? [''] : trimmed.split('\n');
}

function hasTrailingNewline(text: string): boolean {
  return text.endsWith('\n') || text.endsWith('\r');
}

interface RawOp {
  type: DiffLineType;
  oldIndex: number | null;
  newIndex: number | null;
}

/**
 * Myers O((N+M)D) shortest edit script over arrays of strings.
 * Falls back to a linear-time line-matching diff when the edit distance exceeds maxD.
 */
function diffSequences(a: string[], b: string[], maxD = 1600): RawOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) {
    return [];
  }
  if (n === 0) {
    return b.map((_, j) => ({ type: 'add', oldIndex: null, newIndex: j }));
  }
  if (m === 0) {
    return a.map((_, i) => ({ type: 'remove', oldIndex: i, newIndex: null }));
  }

  // Strip common prefix and suffix first to shrink D and speed up typical YAML diffs.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) {
    suffix++;
  }

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  const midOps = myersCore(aMid, bMid, maxD);

  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'context', oldIndex: i, newIndex: i });
  }
  for (let i = 0; i < midOps.length; i++) {
    const op = midOps[i];
    ops.push({
      type: op.type,
      oldIndex: op.oldIndex === null ? null : op.oldIndex + prefix,
      newIndex: op.newIndex === null ? null : op.newIndex + prefix,
    });
  }
  for (let i = 0; i < suffix; i++) {
    ops.push({
      type: 'context',
      oldIndex: n - suffix + i,
      newIndex: m - suffix + i,
    });
  }
  return ops;
}

function myersCore(a: string[], b: string[], maxD: number): RawOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) {
    return [];
  }
  if (n === 0) {
    return b.map((_, j) => ({ type: 'add', oldIndex: null, newIndex: j }));
  }
  if (m === 0) {
    return a.map((_, i) => ({ type: 'remove', oldIndex: i, newIndex: null }));
  }

  const max = Math.min(n + m, maxD);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const kIdx = k + offset;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1])) {
        x = v[kIdx + 1];
      } else {
        x = v[kIdx - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        return backtrackMyers(trace, a, b, offset);
      }
    }
  }

  return fallbackAnchorDiff(a, b);
}

function backtrackMyers(trace: Int32Array[], a: string[], b: string[], offset: number): RawOp[] {
  let x = a.length;
  let y = b.length;
  const ops: RawOp[] = [];

  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d];
    const k = x - y;
    const kIdx = k + offset;
    let prevK: number;
    if (k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = v[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push({ type: 'context', oldIndex: x, newIndex: y });
    }

    if (d > 0) {
      if (x === prevX) {
        y--;
        ops.push({ type: 'add', oldIndex: null, newIndex: y });
      } else {
        x--;
        ops.push({ type: 'remove', oldIndex: x, newIndex: null });
      }
    }
  }

  ops.reverse();
  return ops;
}

/** Linear-time fallback when two files have thousands of differences. */
function fallbackAnchorDiff(a: string[], b: string[]): RawOp[] {
  const ops: RawOp[] = [];
  const nextPos = new Map<string, number[]>();
  for (let j = b.length - 1; j >= 0; j--) {
    const arr = nextPos.get(b[j]);
    if (arr) {
      arr.push(j);
    } else {
      nextPos.set(b[j], [j]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: 'context', oldIndex: i, newIndex: j });
      i++;
      j++;
      continue;
    }
    // Look ahead within a small window to realign on identical lines.
    const candidates = nextPos.get(a[i]);
    let matchedJ = -1;
    if (candidates) {
      while (candidates.length > 0 && candidates[candidates.length - 1] < j) {
        candidates.pop();
      }
      if (candidates.length > 0 && candidates[candidates.length - 1] - j <= 16) {
        matchedJ = candidates[candidates.length - 1];
      }
    }
    if (matchedJ !== -1) {
      while (j < matchedJ) {
        ops.push({ type: 'add', oldIndex: null, newIndex: j });
        j++;
      }
    } else {
      ops.push({ type: 'remove', oldIndex: i, newIndex: null });
      i++;
    }
  }
  while (i < a.length) {
    ops.push({ type: 'remove', oldIndex: i, newIndex: null });
    i++;
  }
  while (j < b.length) {
    ops.push({ type: 'add', oldIndex: null, newIndex: j });
    j++;
  }
  return ops;
}

/** Computes a line-by-line diff between two text strings, preserving EOF final-newline state. */
export function computeLineDiff(original: string, modified: string): DiffLine[] {
  const oldLines = splitLines(original);
  const newLines = splitLines(modified);
  const oldHasNewline = hasTrailingNewline(original);
  const newHasNewline = hasTrailingNewline(modified);

  // Include each line's terminator in the comparison key so EOF newline-only edits and
  // last-line splits (e.g. `"a\nb"` vs `"a\nb\nc"`) are preserved in both the diff viewer
  // and exported patches.
  const oldTagged = oldLines.map((line, i) =>
    i < oldLines.length - 1 || oldHasNewline ? `${line}\n` : line
  );
  const newTagged = newLines.map((line, i) =>
    i < newLines.length - 1 || newHasNewline ? `${line}\n` : line
  );

  const ops = diffSequences(oldTagged, newTagged);
  return ops.map(op => {
    if (op.type === 'add') {
      const idx = op.newIndex!;
      const lineHasNewline = idx < newLines.length - 1 || newHasNewline;
      return {
        type: op.type,
        text: newLines[idx],
        oldLineNumber: null,
        newLineNumber: idx + 1,
        ...(lineHasNewline ? {} : { hasNewline: false }),
      };
    }
    const idx = op.oldIndex!;
    const lineHasNewline = idx < oldLines.length - 1 || oldHasNewline;
    return {
      type: op.type,
      text: oldLines[idx],
      oldLineNumber: idx + 1,
      newLineNumber: op.newIndex === null ? null : op.newIndex + 1,
      ...(lineHasNewline ? {} : { hasNewline: false }),
    };
  });
}

function tokenizeForInlineDiff(line: string): string[] {
  return line.match(/[A-Za-z0-9_.-]+|\s+|./gu) ?? [];
}

function coalesceSegments(segments: InlineSegment[]): InlineSegment[] {
  const result: InlineSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) {
      continue;
    }
    const prev = result[result.length - 1];
    if (prev && prev.changed === seg.changed) {
      prev.text += seg.text;
    } else {
      result.push({ ...seg });
    }
  }
  return result;
}

/** Computes word/token-level intra-line diff segments when two lines are reasonably similar. */
export function computeIntraLineDiff(
  oldText: string,
  newText: string
): { oldSegments: InlineSegment[]; newSegments: InlineSegment[] } {
  if (oldText === newText) {
    return {
      oldSegments: oldText ? [{ text: oldText, changed: false }] : [],
      newSegments: newText ? [{ text: newText, changed: false }] : [],
    };
  }
  if (!oldText || !newText || Math.max(oldText.length, newText.length) > 2000) {
    return {
      oldSegments: oldText ? [{ text: oldText, changed: false }] : [],
      newSegments: newText ? [{ text: newText, changed: false }] : [],
    };
  }

  const aTokens = tokenizeForInlineDiff(oldText);
  const bTokens = tokenizeForInlineDiff(newText);
  const ops = diffSequences(aTokens, bTokens, 400);

  let unchangedNonSpaceChars = 0;
  for (const op of ops) {
    if (op.type === 'context') {
      const tok = aTokens[op.oldIndex!];
      if (tok.trim().length > 0) {
        unchangedNonSpaceChars += tok.length;
      }
    }
  }

  const maxNonSpace = Math.max(
    oldText.replace(/\s+/g, '').length,
    newText.replace(/\s+/g, '').length
  );
  if (maxNonSpace === 0 || unchangedNonSpaceChars / maxNonSpace < 0.3) {
    return {
      oldSegments: [{ text: oldText, changed: false }],
      newSegments: [{ text: newText, changed: false }],
    };
  }

  const oldRaw: InlineSegment[] = [];
  const newRaw: InlineSegment[] = [];
  for (const op of ops) {
    if (op.type === 'context') {
      oldRaw.push({ text: aTokens[op.oldIndex!], changed: false });
      newRaw.push({ text: bTokens[op.newIndex!], changed: false });
    } else if (op.type === 'remove') {
      oldRaw.push({ text: aTokens[op.oldIndex!], changed: true });
    } else {
      newRaw.push({ text: bTokens[op.newIndex!], changed: true });
    }
  }

  return {
    oldSegments: coalesceSegments(oldRaw),
    newSegments: coalesceSegments(newRaw),
  };
}

export interface AnnotatedDiffLine {
  index: number;
  line: DiffLine;
  segments?: InlineSegment[];
  changeGroupIndex: number | null;
  isChangeGroupStart: boolean;
}

export interface AnnotatedSplitRow {
  index: number;
  left: SplitDiffCell | null;
  right: SplitDiffCell | null;
  changeGroupIndex: number | null;
  isChangeGroupStart: boolean;
  /** Index of the underlying DiffLine used to map context folding cleanly. */
  sourceLineIndex: number;
}

export interface PreparedDiffData {
  annotated: AnnotatedDiffLine[];
  splitRows: AnnotatedSplitRow[];
  stats: DiffStats;
}

/**
 * Precomputes intra-line word diffs, split-row pairings, and diff stats once per line diff
 * so interactive view updates (expanding gaps, search) do not repeat Myers intra-line work.
 */
export function prepareAnnotatedDiff(lines: DiffLine[]): PreparedDiffData {
  const annotated: AnnotatedDiffLine[] = [];
  const splitRows: AnnotatedSplitRow[] = [];
  let additions = 0;
  let deletions = 0;
  let changeGroupCount = 0;

  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line.type === 'context') {
      annotated.push({
        index: idx,
        line,
        changeGroupIndex: null,
        isChangeGroupStart: false,
      });
      splitRows.push({
        index: splitRows.length,
        left: {
          type: 'context',
          text: line.text,
          lineNumber: line.oldLineNumber!,
          ...(line.hasNewline === false ? { hasNewline: false } : {}),
        },
        right: {
          type: 'context',
          text: line.text,
          lineNumber: line.newLineNumber!,
          ...(line.hasNewline === false ? { hasNewline: false } : {}),
        },
        changeGroupIndex: null,
        isChangeGroupStart: false,
        sourceLineIndex: idx,
      });
      idx++;
      continue;
    }

    const groupIndex = changeGroupCount++;
    const removes: { index: number; line: DiffLine }[] = [];
    const adds: { index: number; line: DiffLine }[] = [];

    while (idx < lines.length && lines[idx].type !== 'context') {
      if (lines[idx].type === 'remove') {
        removes.push({ index: idx, line: lines[idx] });
        deletions++;
      } else {
        adds.push({ index: idx, line: lines[idx] });
        additions++;
      }
      idx++;
    }

    const pairCount = Math.min(removes.length, adds.length);
    const removeSegments = new Map<number, InlineSegment[]>();
    const addSegments = new Map<number, InlineSegment[]>();
    for (let p = 0; p < pairCount; p++) {
      const { oldSegments, newSegments } = computeIntraLineDiff(
        removes[p].line.text,
        adds[p].line.text
      );
      removeSegments.set(removes[p].index, oldSegments);
      addSegments.set(adds[p].index, newSegments);
    }

    removes.forEach((entry, rIdx) => {
      annotated.push({
        index: entry.index,
        line: entry.line,
        segments: removeSegments.get(entry.index),
        changeGroupIndex: groupIndex,
        isChangeGroupStart: rIdx === 0,
      });
    });
    adds.forEach((entry, aIdx) => {
      annotated.push({
        index: entry.index,
        line: entry.line,
        segments: addSegments.get(entry.index),
        changeGroupIndex: groupIndex,
        isChangeGroupStart: removes.length === 0 && aIdx === 0,
      });
    });

    const maxRows = Math.max(removes.length, adds.length);
    for (let r = 0; r < maxRows; r++) {
      const rem = r < removes.length ? removes[r] : null;
      const add = r < adds.length ? adds[r] : null;
      splitRows.push({
        index: splitRows.length,
        left: rem
          ? {
              type: 'remove',
              text: rem.line.text,
              lineNumber: rem.line.oldLineNumber!,
              segments: removeSegments.get(rem.index),
              ...(rem.line.hasNewline === false ? { hasNewline: false } : {}),
            }
          : null,
        right: add
          ? {
              type: 'add',
              text: add.line.text,
              lineNumber: add.line.newLineNumber!,
              segments: addSegments.get(add.index),
              ...(add.line.hasNewline === false ? { hasNewline: false } : {}),
            }
          : null,
        changeGroupIndex: groupIndex,
        isChangeGroupStart: r === 0,
        sourceLineIndex: rem ? rem.index : add!.index,
      });
    }
  }

  return {
    annotated,
    splitRows,
    stats: { additions, deletions, changeGroupCount },
  };
}

function buildHunkHeader(lines: DiffLine[], gapEndIndex: number, hunkEndIndex: number): string {
  // Compute header counts strictly for the visible hunk ending at hunkEndIndex (next gap or EOF).
  let oldStart: number | null = null;
  let newStart: number | null = null;
  let oldCount = 0;
  let newCount = 0;

  for (let i = gapEndIndex; i < hunkEndIndex; i++) {
    const l = lines[i];
    if (oldStart === null && l.oldLineNumber !== null) {
      oldStart = l.oldLineNumber;
    }
    if (newStart === null && l.newLineNumber !== null) {
      newStart = l.newLineNumber;
    }
    if (l.type !== 'add') {
      oldCount++;
    }
    if (l.type !== 'remove') {
      newCount++;
    }
  }

  return `@@ -${oldStart ?? 0},${oldCount} +${newStart ?? 0},${newCount} @@`;
}

function computeHiddenRanges(
  lines: DiffLine[],
  contextLines: number
): Array<{ startIndex: number; endIndex: number }> {
  const changeIndices: number[] = [];
  lines.forEach((l, i) => {
    if (l.type !== 'context') {
      changeIndices.push(i);
    }
  });

  if (changeIndices.length === 0) {
    return [];
  }

  const ranges: Array<{ startIndex: number; endIndex: number }> = [];
  const firstVisible = Math.max(0, changeIndices[0] - contextLines);
  if (firstVisible > 1) {
    ranges.push({ startIndex: 0, endIndex: firstVisible });
  }

  for (let c = 0; c < changeIndices.length - 1; c++) {
    const prevEnd = changeIndices[c] + contextLines + 1;
    const nextStart = changeIndices[c + 1] - contextLines;
    if (nextStart - prevEnd > 1) {
      ranges.push({ startIndex: prevEnd, endIndex: nextStart });
    }
  }

  const lastVisible = Math.min(
    lines.length,
    changeIndices[changeIndices.length - 1] + contextLines + 1
  );
  if (lines.length - lastVisible > 1) {
    ranges.push({ startIndex: lastVisible, endIndex: lines.length });
  }

  return ranges;
}

/**
 * Builds collapsible unified & split diff view items from computed diff lines.
 */
export function buildDiffViewItems(
  lines: DiffLine[],
  options: {
    contextLines?: number;
    expandAll?: boolean;
    expandedGapIds?: ReadonlySet<string>;
    prepared?: PreparedDiffData;
  } = {}
): DiffViewModel {
  const contextLines = options.contextLines ?? 3;
  const expandAll = options.expandAll ?? false;
  const expandedGapIds = options.expandedGapIds;
  const { annotated, splitRows, stats } = options.prepared ?? prepareAnnotatedDiff(lines);

  const hiddenRanges = expandAll ? [] : computeHiddenRanges(lines, contextLines);
  const gapByStart = new Map<number, DiffGap>();
  hiddenRanges.forEach((range, rangeIdx) => {
    const id = `gap-${range.startIndex}-${range.endIndex}`;
    if (expandedGapIds?.has(id)) {
      return;
    }
    const slice = lines.slice(range.startIndex, range.endIndex);
    const first = slice[0];
    const nextRange = hiddenRanges[rangeIdx + 1];
    const hunkEndIndex = nextRange ? nextRange.startIndex : lines.length;
    gapByStart.set(range.startIndex, {
      kind: 'gap',
      id,
      startIndex: range.startIndex,
      endIndex: range.endIndex,
      hiddenCount: slice.length,
      oldStart: first?.oldLineNumber ?? 1,
      oldCount: slice.filter(l => l.type !== 'add').length,
      newStart: first?.newLineNumber ?? 1,
      newCount: slice.filter(l => l.type !== 'remove').length,
      hunkHeader:
        range.endIndex < lines.length
          ? buildHunkHeader(lines, range.endIndex, hunkEndIndex)
          : `@@ -${first?.oldLineNumber ?? 1},${slice.length} +${first?.newLineNumber ?? 1},${
              slice.length
            } @@`,
      lines: slice,
    });
  });

  const unifiedItems: UnifiedViewItem[] = [];
  let i = 0;
  while (i < annotated.length) {
    const gap = gapByStart.get(i);
    if (gap) {
      unifiedItems.push(gap);
      i = gap.endIndex;
      continue;
    }
    const item = annotated[i];
    unifiedItems.push({
      kind: 'line',
      index: item.index,
      line: item.line,
      segments: item.segments,
      changeGroupIndex: item.changeGroupIndex,
      isChangeGroupStart: item.isChangeGroupStart,
    });
    i++;
  }

  const splitItems: SplitViewItem[] = [];
  let s = 0;
  while (s < splitRows.length) {
    const row = splitRows[s];
    const gap = gapByStart.get(row.sourceLineIndex);
    if (gap) {
      splitItems.push(gap);
      while (s < splitRows.length && splitRows[s].sourceLineIndex < gap.endIndex) {
        s++;
      }
      continue;
    }
    splitItems.push({
      kind: 'row',
      index: row.index,
      left: row.left,
      right: row.right,
      changeGroupIndex: row.changeGroupIndex,
      isChangeGroupStart: row.isChangeGroupStart,
    });
    s++;
  }

  return { unifiedItems, splitItems, stats };
}

/**
 * Generates a standard unified diff string for copying/exporting, preserving missing final
 * newlines via `\ No newline at end of file` markers and reporting newline-only EOF changes.
 */
export function formatUnifiedPatch(
  original: string,
  modified: string,
  originalLabel = 'original',
  modifiedLabel = 'modified',
  contextLines = 3
): string {
  const lines = computeLineDiff(original, modified);
  const hasChanges = lines.some(l => l.type !== 'context');
  if (!hasChanges) {
    return '';
  }

  const hidden = computeHiddenRanges(lines, contextLines);
  const visibleSegments: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const gap of hidden) {
    if (gap.startIndex > cursor) {
      visibleSegments.push({ start: cursor, end: gap.startIndex });
    }
    cursor = gap.endIndex;
  }
  if (cursor < lines.length) {
    visibleSegments.push({ start: cursor, end: lines.length });
  }

  const out = [`--- ${originalLabel}`, `+++ ${modifiedLabel}`];
  for (const seg of visibleSegments) {
    const slice = lines.slice(seg.start, seg.end);
    if (!slice.some(l => l.type !== 'context')) {
      continue;
    }
    const firstOld = slice.find(l => l.oldLineNumber !== null)?.oldLineNumber ?? 0;
    const firstNew = slice.find(l => l.newLineNumber !== null)?.newLineNumber ?? 0;
    const oldCount = slice.filter(l => l.type !== 'add').length;
    const newCount = slice.filter(l => l.type !== 'remove').length;
    out.push(`@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`);
    for (const l of slice) {
      const prefix = l.type === 'add' ? '+' : l.type === 'remove' ? '-' : ' ';
      out.push(`${prefix}${l.text}`);
      if (l.hasNewline === false) {
        out.push('\\ No newline at end of file');
      }
    }
  }
  return `${out.join('\n')}\n`;
}

function classifyYamlScalar(raw: string): YamlTokenType {
  const trimmed = raw.trim();
  if (!trimmed) {
    return 'plain';
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return 'string';
  }
  if (trimmed === 'true' || trimmed === 'false') {
    return 'boolean';
  }
  if (trimmed === 'null' || trimmed === '~') {
    return 'null';
  }
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return 'number';
  }
  return 'string';
}

function findCommentIndex(line: string): number {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return i;
    }
  }
  return -1;
}

/**
 * Lightweight, safe YAML line tokenizer for syntax-highlighting rendered diff lines.
 */
export function tokenizeYamlLine(line: string): YamlToken[] {
  if (!line) {
    return [];
  }

  const tokens: YamlToken[] = [];
  const commentIdx = findCommentIndex(line);
  const rawCodePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  const trailingSpaceMatch = commentIdx >= 0 ? rawCodePart.match(/(\s+)$/) : null;
  const trailingSpace = trailingSpaceMatch ? trailingSpaceMatch[1] : '';
  const codePart = trailingSpace ? rawCodePart.slice(0, -trailingSpace.length) : rawCodePart;
  const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : '';

  let rest = codePart;
  const indentMatch = rest.match(/^(\s+)/);
  if (indentMatch) {
    tokens.push({ text: indentMatch[1], tokenType: 'plain' });
    rest = rest.slice(indentMatch[1].length);
  }

  if (rest.startsWith('- ')) {
    tokens.push({ text: '- ', tokenType: 'punctuation' });
    rest = rest.slice(2);
  } else if (rest === '-') {
    tokens.push({ text: '-', tokenType: 'punctuation' });
    rest = '';
  }

  if (rest.length > 0) {
    // Match `key: ...` or `key:` where key is unquoted or quoted.
    // In YAML, a mapping key is followed by ":" at end-of-line or ":" + whitespace.
    const keyMatch = rest.match(/^((?:"[^"]*"|'[^']*'|[^:\s][^:]*?))(:)(?:(\s+)(.*)|$)/);
    if (keyMatch) {
      tokens.push({ text: keyMatch[1], tokenType: 'key' });
      tokens.push({ text: keyMatch[2], tokenType: 'punctuation' });
      if (keyMatch[3]) {
        tokens.push({ text: keyMatch[3], tokenType: 'plain' });
      }
      if (keyMatch[4]) {
        tokens.push({ text: keyMatch[4], tokenType: classifyYamlScalar(keyMatch[4]) });
      }
      rest = '';
    }
  }

  if (rest.length > 0) {
    tokens.push({ text: rest, tokenType: classifyYamlScalar(rest) });
  }

  if (trailingSpace) {
    tokens.push({ text: trailingSpace, tokenType: 'plain' });
  }
  if (commentPart) {
    tokens.push({ text: commentPart, tokenType: 'comment' });
  }

  return tokens;
}

/**
 * Merges syntax tokens with intra-line diff segments so both highlights render together.
 */
export function mergeTokensWithSegments(
  tokens: YamlToken[],
  segments?: InlineSegment[]
): StyledSegment[] {
  if (!segments || segments.length === 0) {
    return tokens.map(t => ({ ...t, changed: false }));
  }

  const out: StyledSegment[] = [];
  let tIdx = 0;
  let tOff = 0;
  let sIdx = 0;
  let sOff = 0;

  while (tIdx < tokens.length && sIdx < segments.length) {
    const tok = tokens[tIdx];
    const seg = segments[sIdx];
    const take = Math.min(tok.text.length - tOff, seg.text.length - sOff);
    if (take > 0) {
      out.push({
        text: tok.text.slice(tOff, tOff + take),
        tokenType: tok.tokenType,
        changed: seg.changed,
      });
    }
    tOff += take;
    sOff += take;
    if (tOff >= tok.text.length) {
      tIdx++;
      tOff = 0;
    }
    if (sOff >= seg.text.length) {
      sIdx++;
      sOff = 0;
    }
  }

  return out;
}
