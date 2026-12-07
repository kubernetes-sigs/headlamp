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

import { Icon } from '@iconify/react';
import {
  Box,
  Button,
  IconButton,
  InputAdornment,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha, type Theme, useTheme } from '@mui/material/styles';
import React, { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildDiffViewItems,
  computeLineDiff,
  type DiffGap,
  type DiffLine,
  type DiffLineType,
  formatUnifiedPatch,
  type InlineSegment,
  mergeTokensWithSegments,
  prepareAnnotatedDiff,
  type SplitDiffCell,
  type SplitViewItem,
  tokenizeYamlLine,
  type UnifiedViewItem,
  type YamlTokenType,
} from './yamlDiff';

export type DiffViewMode = 'split' | 'unified';

export interface ResourceDiffViewProps {
  /** Original YAML/text shown on the left (in split mode) or as deletions. */
  original: string;
  /** Modified YAML/text shown on the right (in split mode) or as additions. */
  modified: string;
  /** Label for the original side (e.g. "staging / default / web"). */
  originalLabel?: string;
  /** Label for the modified side (e.g. "prod / default / web"). */
  modifiedLabel?: string;
  /** Initial view layout. Defaults to 'split'. */
  defaultViewMode?: DiffViewMode;
  /** Whether to collapse long unchanged sections by default. Defaults to true. */
  collapseUnchanged?: boolean;
  /** Message displayed when there are no differences and full YAML is collapsed. */
  emptyMessage?: string;
  /** Optional handler to swap original and modified sides. */
  onSwapSides?: () => void;
  /** Optional controls rendered inside the diff header bar. */
  headerExtras?: ReactNode;
  /** Optional max height for the scrollable diff area. */
  maxHeight?: string | number;
  /** Optional height for the outer container (e.g. '100%' inside an Activity). */
  height?: string | number;
}

interface DiffPalette {
  headerBg: string;
  labelBg: string;
  surfaceBg: string;
  border: string;
  gutterText: string;
  codeText: string;
  addBg: string;
  addGutterBg: string;
  addWordBg: string;
  addAccent: string;
  removeBg: string;
  removeGutterBg: string;
  removeWordBg: string;
  removeAccent: string;
  hunkBg: string;
  hunkGutterBg: string;
  hunkHoverBg: string;
  hunkText: string;
  hunkAction: string;
  emptyCellBg: string;
  emptyCellStripe: string;
  rowHoverBg: string;
  activeHunkRing: string;
  neutralBlock: string;
  searchMatchBg: string;
  searchCurrentBg: string;
  searchText: string;
  syntax: Record<YamlTokenType, string>;
}

const VIRTUALIZE_THRESHOLD = 200;
const DEFAULT_LINE_ROW_HEIGHT = 20;
const DEFAULT_GAP_ROW_HEIGHT = 30;
const DEFAULT_VIEWPORT_HEIGHT = 600;
const DEFAULT_CONTAINER_WIDTH = 800;
const VIRTUAL_OVERSCAN = 15;

const VISUALLY_HIDDEN_SX = {
  border: 0,
  clip: 'rect(0 0 0 0)',
  height: '1px',
  margin: '-1px',
  overflow: 'hidden',
  padding: 0,
  position: 'absolute',
  whiteSpace: 'nowrap',
  width: '1px',
} as const;

function getDiffPalette(theme: Theme): DiffPalette {
  const isDark = theme.palette.mode === 'dark';
  if (isDark) {
    return {
      headerBg: theme.palette.background.muted || '#161b22',
      labelBg: alpha('#ffffff', 0.03),
      surfaceBg: theme.palette.background.paper || '#0d1117',
      border: theme.palette.divider,
      gutterText: '#bcc4ce',
      codeText: theme.palette.text.primary || '#e6edf3',
      addBg: 'rgba(46, 160, 67, 0.15)',
      addGutterBg: 'rgba(46, 160, 67, 0.22)',
      addWordBg: 'rgba(46, 160, 67, 0.34)',
      addAccent: '#56d364',
      removeBg: 'rgba(248, 81, 73, 0.15)',
      removeGutterBg: 'rgba(248, 81, 73, 0.22)',
      removeWordBg: 'rgba(248, 81, 73, 0.32)',
      removeAccent: '#ff938a',
      hunkBg: 'rgba(56, 139, 253, 0.14)',
      hunkGutterBg: 'rgba(56, 139, 253, 0.2)',
      hunkHoverBg: 'rgba(56, 139, 253, 0.22)',
      hunkText: '#bcc4ce',
      hunkAction: '#79c0ff',
      emptyCellBg: 'rgba(110, 118, 129, 0.07)',
      emptyCellStripe: 'rgba(110, 118, 129, 0.14)',
      rowHoverBg: 'rgba(255, 255, 255, 0.04)',
      activeHunkRing: theme.palette.primary.main,
      neutralBlock: '#30363d',
      searchMatchBg: 'rgba(187, 128, 9, 0.38)',
      searchCurrentBg: 'rgba(210, 115, 30, 0.55)',
      searchText: '#ffffff',
      syntax: {
        plain: theme.palette.text.primary || '#e6edf3',
        key: '#8ccbff',
        string: '#b6e3ff',
        number: '#8ccbff',
        boolean: '#ffb4ae',
        null: '#dfc0ff',
        comment: '#bcc4ce',
        punctuation: '#bcc4ce',
      },
    };
  }

  return {
    headerBg: theme.palette.background.muted || '#f6f8fa',
    labelBg: '#f6f8fa',
    surfaceBg: theme.palette.background.paper || '#ffffff',
    border: theme.palette.divider,
    gutterText: '#505962',
    codeText: '#1f2328',
    addBg: '#e6ffec',
    addGutterBg: '#ccffd8',
    addWordBg: '#abf2bc',
    addAccent: '#116329',
    removeBg: '#ffebe9',
    removeGutterBg: '#ffd7d5',
    removeWordBg: 'rgba(255, 129, 130, 0.34)',
    removeAccent: '#a40e26',
    hunkBg: '#ddf4ff',
    hunkGutterBg: '#d0ebff',
    hunkHoverBg: '#cae8ff',
    hunkText: '#505962',
    hunkAction: '#0550ae',
    emptyCellBg: '#f6f8fa',
    emptyCellStripe: 'rgba(175, 184, 193, 0.18)',
    rowHoverBg: 'rgba(31, 35, 40, 0.03)',
    activeHunkRing: theme.palette.primary.main,
    neutralBlock: '#d0d7de',
    searchMatchBg: '#fff8c5',
    searchCurrentBg: '#f6a434',
    searchText: '#1f2328',
    syntax: {
      plain: '#1f2328',
      key: '#0550ae',
      string: '#0a3069',
      number: '#0550ae',
      boolean: '#a40e26',
      null: '#5a32a3',
      comment: '#505962',
      punctuation: '#505962',
    },
  };
}

function getDiffStatBlocks(
  additions: number,
  deletions: number
): Array<'add' | 'remove' | 'neutral'> {
  const total = additions + deletions;
  if (total === 0) {
    return ['neutral', 'neutral', 'neutral', 'neutral', 'neutral'];
  }

  let addBlocks = additions > 0 ? Math.max(1, Math.round((additions / total) * 5)) : 0;
  let removeBlocks = deletions > 0 ? Math.max(1, Math.round((deletions / total) * 5)) : 0;

  while (addBlocks + removeBlocks > 5) {
    if (addBlocks >= removeBlocks && addBlocks > 1) {
      addBlocks--;
    } else if (removeBlocks > 1) {
      removeBlocks--;
    } else {
      break;
    }
  }

  const neutralBlocks = Math.max(0, 5 - addBlocks - removeBlocks);
  return [
    ...Array<'add'>(addBlocks).fill('add'),
    ...Array<'remove'>(removeBlocks).fill('remove'),
    ...Array<'neutral'>(neutralBlocks).fill('neutral'),
  ];
}

function renderCodeContent(
  text: string,
  lineType: DiffLineType,
  segments: InlineSegment[] | undefined,
  palette: DiffPalette,
  searchQuery: string,
  isCurrentSearchLine: boolean
): ReactNode {
  if (!text) {
    return '\u00a0';
  }

  const tokens = tokenizeYamlLine(text);
  const styled = mergeTokensWithSegments(tokens, segments);
  const trimmedQuery = searchQuery.trim();

  // Compute match character intervals directly on `text` so search works across token boundaries
  // without Unicode case-folding length shifts.
  const matchIntervals: Array<{ start: number; end: number }> = [];
  if (trimmedQuery) {
    const escaped = trimmedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'giu');
    let match: RegExpExecArray | null = regex.exec(text);
    while (match !== null) {
      if (match[0].length === 0) {
        break;
      }
      matchIntervals.push({ start: match.index, end: match.index + match[0].length });
      match = regex.exec(text);
    }
  }

  const wordMarkBg = lineType === 'add' ? palette.addWordBg : palette.removeWordBg;
  let cursor = 0;

  return styled.map((seg, segIdx) => {
    const segStart = cursor;
    const segEnd = cursor + seg.text.length;
    cursor = segEnd;

    const baseStyle: React.CSSProperties = {
      color: palette.syntax[seg.tokenType],
      fontStyle: seg.tokenType === 'comment' ? 'italic' : undefined,
      backgroundColor: seg.changed ? wordMarkBg : undefined,
      borderRadius: seg.changed ? '2px' : undefined,
    };

    if (matchIntervals.length === 0) {
      return (
        <span key={segIdx} style={baseStyle}>
          {seg.text}
        </span>
      );
    }

    const parts: ReactNode[] = [];
    let localPos = segStart;
    for (const m of matchIntervals) {
      if (m.end <= localPos || m.start >= segEnd) {
        continue;
      }
      if (m.start > localPos) {
        parts.push(seg.text.slice(localPos - segStart, m.start - segStart));
      }
      const overlapStart = Math.max(m.start, localPos);
      const overlapEnd = Math.min(m.end, segEnd);
      parts.push(
        <mark
          key={`${segIdx}-${overlapStart}`}
          style={{
            backgroundColor: isCurrentSearchLine ? palette.searchCurrentBg : palette.searchMatchBg,
            color: palette.searchText,
            borderRadius: '2px',
            padding: '0 1px',
          }}
        >
          {seg.text.slice(overlapStart - segStart, overlapEnd - segStart)}
        </mark>
      );
      localPos = overlapEnd;
    }
    if (localPos < segEnd) {
      parts.push(seg.text.slice(localPos - segStart));
    }

    return (
      <span key={segIdx} style={baseStyle}>
        {parts}
      </span>
    );
  });
}

function getViewItemKey(item: SplitViewItem | UnifiedViewItem, mode: DiffViewMode): string {
  if (item.kind === 'gap') {
    return item.id;
  }
  return `${mode === 'split' ? 's' : 'u'}-${item.index}`;
}

function findRowIndexAtOffset(offsets: Float64Array, offset: number): number {
  const lastRow = offsets.length - 2;
  if (lastRow <= 0 || offset <= 0) {
    return 0;
  }
  let low = 0;
  let high = lastRow;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (offsets[mid] <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

const EMPTY_HEIGHTS: Record<string, number> = {};

function computeVirtualOffsets(
  items: Array<SplitViewItem | UnifiedViewItem>,
  viewMode: DiffViewMode,
  wrapLines: boolean,
  containerWidth: number,
  measuredHeights: Record<string, number>
): Float64Array {
  const arr = new Float64Array(items.length + 1);
  const width = containerWidth > 0 ? containerWidth : DEFAULT_CONTAINER_WIDTH;
  const codeColWidth =
    viewMode === 'split'
      ? Math.max(120, Math.floor((width - 136) / 2) - 16)
      : Math.max(160, width - 132);
  const charsPerLine = Math.max(20, Math.floor(codeColWidth / 7.5));

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemKey = getViewItemKey(item, viewMode);
    const measured = measuredHeights[itemKey];
    let rowHeight: number;
    if (measured !== undefined) {
      rowHeight = measured;
    } else if (item.kind === 'gap') {
      rowHeight = DEFAULT_GAP_ROW_HEIGHT;
    } else if (!wrapLines) {
      rowHeight = DEFAULT_LINE_ROW_HEIGHT;
    } else {
      const noNewlineBadgeChars = 26;
      const textLength =
        item.kind === 'row'
          ? Math.max(
              (item.left?.text.length ?? 0) +
                (item.left?.hasNewline === false ? noNewlineBadgeChars : 0),
              (item.right?.text.length ?? 0) +
                (item.right?.hasNewline === false ? noNewlineBadgeChars : 0)
            )
          : item.line.text.length + (item.line.hasNewline === false ? noNewlineBadgeChars : 0);
      const wrappedLines = Math.max(1, Math.ceil(textLength / charsPerLine));
      rowHeight = wrappedLines * DEFAULT_LINE_ROW_HEIGHT;
    }
    arr[i + 1] = arr[i] + rowHeight;
  }
  return arr;
}

function computeCenteredScrollTop(
  offsets: Float64Array,
  itemIndex: number,
  container: HTMLDivElement | null,
  viewportHeight: number
): number {
  const rowTop = offsets[itemIndex];
  const rowBottom = offsets[itemIndex + 1];
  const effectiveViewport =
    (container?.clientHeight ?? 0) > 0
      ? container!.clientHeight
      : viewportHeight > 0
      ? viewportHeight
      : DEFAULT_VIEWPORT_HEIGHT;
  return Math.max(
    0,
    rowTop - Math.max(0, Math.floor((effectiveViewport - (rowBottom - rowTop)) / 2))
  );
}

function computeExpandedGapIdsForSearch(
  baseExpandedGapIds: Set<string>,
  unifiedItems: UnifiedViewItem[],
  query: string
): Set<string> {
  const q = query.trim().toLowerCase();
  if (!q) {
    return baseExpandedGapIds;
  }
  const next = new Set(baseExpandedGapIds);
  for (const item of unifiedItems) {
    if (item.kind === 'gap' && item.lines.some(l => l.text.toLowerCase().includes(q))) {
      next.add(item.id);
    }
  }
  return next;
}

function computeSearchMatches(
  items: Array<SplitViewItem | UnifiedViewItem>,
  query: string
): Array<{ key: string; itemIndex: number }> {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [];
  }
  const matches: Array<{ key: string; itemIndex: number }> = [];
  items.forEach((item, idx) => {
    if (item.kind === 'gap') {
      return;
    }
    if (item.kind === 'line') {
      if (item.line.text.toLowerCase().includes(q)) {
        matches.push({ key: `u-${item.index}`, itemIndex: idx });
      }
      return;
    }
    const leftMatch = item.left?.text.toLowerCase().includes(q);
    const rightMatch = item.right?.text.toLowerCase().includes(q);
    if (leftMatch || rightMatch) {
      matches.push({ key: `s-${item.index}`, itemIndex: idx });
    }
  });
  return matches;
}

const MONOSPACE_FONT =
  'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

/**
 * GitHub-inspired YAML/text diff viewer with Split and Unified views, collapsible unchanged
 * regions, intra-line word highlights, diffstat meter, change navigation, search, and copy patch.
 */
export default function ResourceDiffView({
  original,
  modified,
  originalLabel,
  modifiedLabel,
  defaultViewMode = 'split',
  collapseUnchanged = true,
  emptyMessage,
  onSwapSides,
  headerExtras,
  maxHeight,
  height,
}: ResourceDiffViewProps) {
  const { t } = useTranslation(['translation']);
  const theme = useTheme();
  const palette = useMemo(() => getDiffPalette(theme), [theme]);

  const [viewMode, setViewMode] = useState<DiffViewMode>(defaultViewMode);
  const [expandAll, setExpandAll] = useState(!collapseUnchanged);
  const [expandedGapIds, setExpandedGapIds] = useState<Set<string>>(() => new Set());
  const [wrapLines, setWrapLines] = useState(false);
  const [showFullWhenIdentical, setShowFullWhenIdentical] = useState(false);
  const [activeChangeIdx, setActiveChangeIdx] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchMatchIdx, setActiveSearchMatchIdx] = useState(0);
  const [copied, setCopied] = useState(false);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT);
  const [containerWidth, setContainerWidth] = useState(DEFAULT_CONTAINER_WIDTH);
  const layoutWidthScope = wrapLines ? containerWidth : 0;
  const [measuredState, setMeasuredState] = useState<{
    diffLines: DiffLine[];
    viewMode: DiffViewMode;
    wrapLines: boolean;
    widthScope: number;
    heights: Record<string, number>;
  }>(() => ({
    diffLines: [],
    viewMode: defaultViewMode,
    wrapLines: false,
    widthScope: 0,
    heights: EMPTY_HEIGHTS,
  }));

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const rowElementRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const knownHeightsScopeRef = useRef<{
    diffLines: DiffLine[];
    viewMode: DiffViewMode;
    wrapLines: boolean;
    widthScope: number;
  }>({
    diffLines: [],
    viewMode: defaultViewMode,
    wrapLines: false,
    widthScope: 0,
  });
  const knownHeightsRef = useRef<Record<string, number>>({});
  const pendingHeightBatchRef = useRef<Record<string, number>>({});
  const rafMeasureRef = useRef<number | null>(null);
  const pendingScrollRowIndexRef = useRef<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      if (rafMeasureRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafMeasureRef.current);
      }
    };
  }, []);

  const diffLines = useMemo(() => computeLineDiff(original, modified), [original, modified]);
  const preparedDiff = useMemo(() => prepareAnnotatedDiff(diffLines), [diffLines]);

  const rawModel = useMemo(
    () =>
      buildDiffViewItems(diffLines, {
        contextLines: 3,
        expandAll: false,
        prepared: preparedDiff,
      }),
    [diffLines, preparedDiff]
  );

  // Auto-expand gaps whose hidden lines match an active search query.
  const effectiveExpandedGapIds = useMemo(
    () => computeExpandedGapIdsForSearch(expandedGapIds, rawModel.unifiedItems, searchQuery),
    [expandedGapIds, rawModel.unifiedItems, searchQuery]
  );

  const model = useMemo(
    () =>
      buildDiffViewItems(diffLines, {
        contextLines: 3,
        expandAll,
        expandedGapIds: effectiveExpandedGapIds,
        prepared: preparedDiff,
      }),
    [diffLines, expandAll, effectiveExpandedGapIds, preparedDiff]
  );

  const hasChanges = model.stats.additions > 0 || model.stats.deletions > 0;
  const hasActiveSearch = searchQuery.trim().length > 0;
  const showTable = hasChanges || showFullWhenIdentical || hasActiveSearch;
  const hasCollapsedGaps = useMemo(
    () => rawModel.unifiedItems.some(item => item.kind === 'gap'),
    [rawModel.unifiedItems]
  );

  const activeItems = viewMode === 'split' ? model.splitItems : model.unifiedItems;
  const isVirtualized = activeItems.length > VIRTUALIZE_THRESHOLD;
  const isScrollableViewport = isVirtualized || Boolean(maxHeight) || Boolean(height);
  const effectiveMaxHeight = maxHeight ?? (!height && isVirtualized ? '70vh' : undefined);

  const measuredHeights = useMemo(
    () =>
      measuredState.diffLines === diffLines &&
      measuredState.viewMode === viewMode &&
      measuredState.wrapLines === wrapLines &&
      measuredState.widthScope === layoutWidthScope
        ? measuredState.heights
        : EMPTY_HEIGHTS,
    [diffLines, layoutWidthScope, measuredState, viewMode, wrapLines]
  );

  useEffect(() => {
    if (!showTable) {
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const updateSize = () => {
      if (container.clientHeight > 0) {
        setViewportHeight(container.clientHeight);
      }
      if (container.clientWidth > 0) {
        setContainerWidth(prev => (prev !== container.clientWidth ? container.clientWidth : prev));
      }
    };
    updateSize();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(updateSize);
    observer.observe(container);
    return () => observer.disconnect();
  }, [showTable]);

  const offsets = useMemo(() => {
    if (!isVirtualized) {
      return null;
    }
    return computeVirtualOffsets(activeItems, viewMode, wrapLines, containerWidth, measuredHeights);
  }, [activeItems, containerWidth, isVirtualized, measuredHeights, viewMode, wrapLines]);

  const { startIndex, endIndex, topSpacerHeight, bottomSpacerHeight } = useMemo(() => {
    if (activeItems.length === 0) {
      return {
        startIndex: 0,
        endIndex: -1,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
      };
    }
    if (!isVirtualized || !offsets) {
      return {
        startIndex: 0,
        endIndex: activeItems.length - 1,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
      };
    }
    const totalHeight = offsets[activeItems.length];
    const effectiveViewport = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
    const clampedScrollTop = Math.min(scrollTop, Math.max(0, totalHeight - effectiveViewport));
    const firstVisible = findRowIndexAtOffset(offsets, clampedScrollTop);
    const lastVisible = findRowIndexAtOffset(offsets, clampedScrollTop + effectiveViewport);
    const start = Math.max(0, firstVisible - VIRTUAL_OVERSCAN);
    const end = Math.min(activeItems.length - 1, lastVisible + VIRTUAL_OVERSCAN);
    return {
      startIndex: start,
      endIndex: end,
      topSpacerHeight: offsets[start],
      bottomSpacerHeight: Math.max(0, totalHeight - offsets[end + 1]),
    };
  }, [activeItems.length, isVirtualized, offsets, scrollTop, viewportHeight]);

  const visibleItems = useMemo(() => {
    if (endIndex < startIndex) {
      return [];
    }
    return activeItems.slice(startIndex, endIndex + 1);
  }, [activeItems, endIndex, startIndex]);

  const changeGroupRowIndices = useMemo(() => {
    const map = new Map<number, number>();
    activeItems.forEach((item, idx) => {
      if (item.kind !== 'gap' && item.isChangeGroupStart && item.changeGroupIndex !== null) {
        map.set(item.changeGroupIndex, idx);
      }
    });
    return map;
  }, [activeItems]);

  const searchMatches = useMemo(
    () => computeSearchMatches(activeItems, searchQuery),
    [activeItems, searchQuery]
  );

  const boundedActiveChangeIdx =
    model.stats.changeGroupCount > 0
      ? Math.min(activeChangeIdx, model.stats.changeGroupCount - 1)
      : 0;

  const boundedSearchMatchIdx =
    searchMatches.length > 0 ? Math.min(activeSearchMatchIdx, searchMatches.length - 1) : 0;

  const currentSearchMatchKey =
    searchMatches.length > 0 ? searchMatches[boundedSearchMatchIdx].key : null;

  const diffStatBlocks = useMemo(
    () => getDiffStatBlocks(model.stats.additions, model.stats.deletions),
    [model.stats.additions, model.stats.deletions]
  );

  const scrollToRowIndex = useCallback(
    (itemIndex: number | undefined) => {
      if (itemIndex === undefined || itemIndex < 0 || itemIndex >= activeItems.length) {
        return;
      }
      if (isVirtualized && offsets) {
        const container = scrollContainerRef.current;
        const nextTop = computeCenteredScrollTop(offsets, itemIndex, container, viewportHeight);
        pendingScrollRowIndexRef.current = itemIndex;
        if (container) {
          container.scrollTop = nextTop;
        }
        setScrollTop(nextTop);
        return;
      }
      const row = rowElementRefs.current.get(itemIndex);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else {
        pendingScrollRowIndexRef.current = itemIndex;
      }
    },
    [activeItems.length, isVirtualized, offsets, viewportHeight]
  );

  useEffect(() => {
    const targetIdx = pendingScrollRowIndexRef.current;
    if (targetIdx === null) {
      return;
    }
    const row = rowElementRefs.current.get(targetIdx);
    if (row) {
      pendingScrollRowIndexRef.current = null;
      if (typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [endIndex, searchQuery, startIndex, visibleItems]);

  // Keep DOM scrollTop within bounds if the diff shrinks (render clamping already handles state).
  useEffect(() => {
    if (!isVirtualized || !offsets) {
      return;
    }
    const effectiveViewport = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
    const maxScroll = Math.max(0, offsets[activeItems.length] - effectiveViewport);
    if (scrollContainerRef.current && scrollContainerRef.current.scrollTop > maxScroll) {
      scrollContainerRef.current.scrollTop = maxScroll;
    }
  }, [activeItems.length, isVirtualized, offsets, viewportHeight]);

  const handleStepChange = useCallback(
    (delta: number) => {
      if (model.stats.changeGroupCount === 0) {
        return;
      }
      const nextIdx =
        (boundedActiveChangeIdx + delta + model.stats.changeGroupCount) %
        model.stats.changeGroupCount;
      setActiveChangeIdx(nextIdx);
      scrollToRowIndex(changeGroupRowIndices.get(nextIdx));
    },
    [boundedActiveChangeIdx, changeGroupRowIndices, model.stats.changeGroupCount, scrollToRowIndex]
  );

  const handleStepSearchMatch = useCallback(
    (delta: number) => {
      if (searchMatches.length === 0) {
        return;
      }
      const nextIdx = (boundedSearchMatchIdx + delta + searchMatches.length) % searchMatches.length;
      setActiveSearchMatchIdx(nextIdx);
      scrollToRowIndex(searchMatches[nextIdx].itemIndex);
    },
    [boundedSearchMatchIdx, scrollToRowIndex, searchMatches]
  );

  const handleSearchChange = useCallback(
    (nextQuery: string) => {
      setSearchQuery(nextQuery);
      setActiveSearchMatchIdx(0);
      if (!nextQuery.trim()) {
        pendingScrollRowIndexRef.current = null;
        return;
      }
      const nextExpandedGapIds = computeExpandedGapIdsForSearch(
        expandedGapIds,
        rawModel.unifiedItems,
        nextQuery
      );
      const nextModel = buildDiffViewItems(diffLines, {
        contextLines: 3,
        expandAll,
        expandedGapIds: nextExpandedGapIds,
        prepared: preparedDiff,
      });
      const nextItems = viewMode === 'split' ? nextModel.splitItems : nextModel.unifiedItems;
      const nextMatches = computeSearchMatches(nextItems, nextQuery);
      if (nextMatches.length === 0) {
        pendingScrollRowIndexRef.current = null;
        return;
      }
      const itemIndex = nextMatches[0].itemIndex;
      pendingScrollRowIndexRef.current = itemIndex;
      if (nextItems.length <= VIRTUALIZE_THRESHOLD) {
        return;
      }
      const nextOffsets = computeVirtualOffsets(
        nextItems,
        viewMode,
        wrapLines,
        containerWidth,
        measuredHeights
      );
      const container = scrollContainerRef.current;
      const nextTop = computeCenteredScrollTop(nextOffsets, itemIndex, container, viewportHeight);
      if (container) {
        container.scrollTop = nextTop;
      }
      setScrollTop(nextTop);
    },
    [
      containerWidth,
      diffLines,
      expandAll,
      expandedGapIds,
      measuredHeights,
      preparedDiff,
      rawModel.unifiedItems,
      viewMode,
      viewportHeight,
      wrapLines,
    ]
  );

  const handleExpandGap = useCallback((gapId: string) => {
    setExpandedGapIds(prev => {
      const next = new Set(prev);
      next.add(gapId);
      return next;
    });
  }, []);

  const handleToggleExpandAll = useCallback(() => {
    pendingScrollRowIndexRef.current = null;
    setExpandAll(prev => {
      const next = !prev;
      if (!next) {
        setExpandedGapIds(new Set());
      }
      return next;
    });
    setScrollTop(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, []);

  const handleCopyDiff = useCallback(async () => {
    const textToCopy = hasChanges
      ? formatUnifiedPatch(original, modified, originalLabel, modifiedLabel)
      : modified;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(textToCopy);
        setCopied(true);
        if (copyTimerRef.current) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      // Clipboard unavailable (e.g. non-HTTPS context); fail quietly without breaking UI.
    }
  }, [hasChanges, modified, modifiedLabel, original, originalLabel]);

  const setRenderedRowRef = useCallback(
    (itemIndex: number, itemKey: string, el: HTMLTableRowElement | null) => {
      if (el) {
        rowElementRefs.current.set(itemIndex, el);
        if (isVirtualized && wrapLines) {
          const scope = knownHeightsScopeRef.current;
          if (
            scope.diffLines !== diffLines ||
            scope.viewMode !== viewMode ||
            scope.wrapLines !== wrapLines ||
            scope.widthScope !== layoutWidthScope
          ) {
            if (rafMeasureRef.current !== null && typeof cancelAnimationFrame === 'function') {
              cancelAnimationFrame(rafMeasureRef.current);
              rafMeasureRef.current = null;
            }
            knownHeightsScopeRef.current = {
              diffLines,
              viewMode,
              wrapLines,
              widthScope: layoutWidthScope,
            };
            knownHeightsRef.current = {};
            pendingHeightBatchRef.current = {};
          }
          const measuredHeight = el.getBoundingClientRect().height;
          if (measuredHeight > 0) {
            const prev = knownHeightsRef.current[itemKey];
            if (prev === undefined || Math.abs(prev - measuredHeight) > 0.5) {
              knownHeightsRef.current[itemKey] = measuredHeight;
              pendingHeightBatchRef.current[itemKey] = measuredHeight;
              if (rafMeasureRef.current === null && typeof requestAnimationFrame === 'function') {
                const captureScope = knownHeightsScopeRef.current;
                rafMeasureRef.current = requestAnimationFrame(() => {
                  rafMeasureRef.current = null;
                  if (knownHeightsScopeRef.current !== captureScope) {
                    return;
                  }
                  const batch = pendingHeightBatchRef.current;
                  pendingHeightBatchRef.current = {};
                  if (Object.keys(batch).length > 0) {
                    setMeasuredState(prevState => {
                      const sameScope =
                        prevState.diffLines === captureScope.diffLines &&
                        prevState.viewMode === captureScope.viewMode &&
                        prevState.wrapLines === captureScope.wrapLines &&
                        prevState.widthScope === captureScope.widthScope;
                      return {
                        ...captureScope,
                        heights: sameScope ? { ...prevState.heights, ...batch } : batch,
                      };
                    });
                  }
                });
              }
            }
          }
        }
      } else {
        rowElementRefs.current.delete(itemIndex);
      }
    },
    [diffLines, isVirtualized, layoutWidthScope, viewMode, wrapLines]
  );

  const origSideLabel = originalLabel || t('translation|Original');
  const modSideLabel = modifiedLabel || t('translation|Modified');

  const getChangeLabel = (type: DiffLineType) =>
    type === 'add'
      ? t('translation|Added')
      : type === 'remove'
      ? t('translation|Removed')
      : t('translation|Unchanged');

  const renderNoNewlineIndicator = () => (
    <>
      {' '}
      <Box
        component="span"
        sx={{
          ml: 0.75,
          px: 0.5,
          display: 'inline-block',
          lineHeight: '16px',
          borderRadius: '2px',
          border: `1px solid ${palette.border}`,
          fontFamily: theme.typography.fontFamily,
          fontSize: '0.6875rem',
          fontStyle: 'italic',
          color: palette.gutterText,
          userSelect: 'none',
        }}
      >
        {t('translation|No newline at end of file')}
      </Box>
    </>
  );

  const renderGapRow = (gap: DiffGap, colSpan: number, itemIndex: number) => (
    <Box
      component="tr"
      key={gap.id}
      aria-rowindex={isVirtualized ? itemIndex + 2 : undefined}
      ref={(el: HTMLTableRowElement | null) =>
        setRenderedRowRef(itemIndex, getViewItemKey(gap, viewMode), el)
      }
      sx={{
        backgroundColor: palette.hunkBg,
        borderTop: `1px solid ${palette.border}`,
        borderBottom: `1px solid ${palette.border}`,
        '&:hover': {
          backgroundColor: palette.hunkHoverBg,
        },
      }}
    >
      <Box
        component="td"
        colSpan={colSpan}
        sx={{
          p: 0,
        }}
      >
        <Button
          fullWidth
          size="small"
          onClick={() => handleExpandGap(gap.id)}
          aria-label={t('translation|Expand {{count}} unchanged lines', {
            count: gap.hiddenCount,
          })}
          sx={{
            justifyContent: 'flex-start',
            textTransform: 'none',
            borderRadius: 0,
            py: 0.4,
            px: 1.5,
            gap: 1.5,
            fontFamily: MONOSPACE_FONT,
            fontSize: '0.75rem',
            color: palette.hunkText,
            '&:hover': {
              backgroundColor: 'transparent',
            },
          }}
        >
          <Box
            component="span"
            sx={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 0.5,
              color: palette.hunkAction,
              fontWeight: 600,
              fontFamily: theme.typography.fontFamily,
            }}
          >
            <Icon icon="mdi:unfold-more-horizontal" width="1rem" height="1rem" aria-hidden />
            {t('translation|Expand {{count}} unchanged lines', { count: gap.hiddenCount })}
          </Box>
          <Box component="span" sx={{ opacity: 0.85 }}>
            {gap.hunkHeader}
          </Box>
        </Button>
      </Box>
    </Box>
  );

  const renderSplitCell = (
    cell: SplitDiffCell | null,
    isCurrentSearchLine: boolean,
    isLeft: boolean
  ) => {
    if (!cell) {
      return (
        <>
          <Box
            component="td"
            sx={{
              width: '48px',
              minWidth: '48px',
              backgroundColor: palette.emptyCellBg,
              backgroundImage: `repeating-linear-gradient(-45deg, transparent, transparent 4px, ${palette.emptyCellStripe} 4px, ${palette.emptyCellStripe} 5px)`,
              borderRight: `1px solid ${palette.border}`,
              borderLeft: isLeft ? undefined : `1px solid ${palette.border}`,
              userSelect: 'none',
            }}
          />
          <Box
            component="td"
            sx={{
              width: '20px',
              minWidth: '20px',
              backgroundColor: palette.emptyCellBg,
              backgroundImage: `repeating-linear-gradient(-45deg, transparent, transparent 4px, ${palette.emptyCellStripe} 4px, ${palette.emptyCellStripe} 5px)`,
              userSelect: 'none',
            }}
          />
          <Box
            component="td"
            sx={{
              backgroundColor: palette.emptyCellBg,
              backgroundImage: `repeating-linear-gradient(-45deg, transparent, transparent 4px, ${palette.emptyCellStripe} 4px, ${palette.emptyCellStripe} 5px)`,
              borderRight: isLeft ? `1px solid ${palette.border}` : undefined,
            }}
          />
        </>
      );
    }

    const rowBg =
      cell.type === 'add'
        ? palette.addBg
        : cell.type === 'remove'
        ? palette.removeBg
        : 'transparent';
    const gutterBg =
      cell.type === 'add'
        ? palette.addGutterBg
        : cell.type === 'remove'
        ? palette.removeGutterBg
        : 'transparent';
    const marker = cell.type === 'add' ? '+' : cell.type === 'remove' ? '-' : ' ';
    const markerColor =
      cell.type === 'add'
        ? palette.addAccent
        : cell.type === 'remove'
        ? palette.removeAccent
        : palette.gutterText;

    return (
      <>
        <Box
          component="td"
          data-line-number={cell.lineNumber}
          sx={{
            width: '48px',
            minWidth: '48px',
            px: 1,
            textAlign: 'right',
            verticalAlign: 'top',
            fontFamily: MONOSPACE_FONT,
            fontSize: '0.75rem',
            lineHeight: '20px',
            fontVariantNumeric: 'tabular-nums',
            color: palette.gutterText,
            backgroundColor: gutterBg,
            borderRight: `1px solid ${palette.border}`,
            borderLeft: isLeft ? undefined : `1px solid ${palette.border}`,
            userSelect: 'none',
          }}
        >
          {cell.lineNumber}
        </Box>
        <Box
          component="td"
          sx={{
            width: '20px',
            minWidth: '20px',
            textAlign: 'center',
            verticalAlign: 'top',
            fontFamily: MONOSPACE_FONT,
            fontSize: '0.75rem',
            lineHeight: '20px',
            fontWeight: cell.type === 'context' ? 400 : 700,
            color: markerColor,
            backgroundColor: rowBg,
            userSelect: 'none',
          }}
        >
          <Box component="span" aria-hidden="true">
            {marker}
          </Box>
          <Box component="span" sx={VISUALLY_HIDDEN_SX}>
            {getChangeLabel(cell.type)}
          </Box>
        </Box>
        <Box
          component="td"
          sx={{
            p: 0,
            verticalAlign: 'top',
            backgroundColor: rowBg,
            borderRight: isLeft ? `1px solid ${palette.border}` : undefined,
            overflow: 'hidden',
          }}
        >
          <Box
            sx={{
              px: 1,
              fontFamily: MONOSPACE_FONT,
              fontSize: '0.75rem',
              lineHeight: '20px',
              color: palette.codeText,
              overflowX: wrapLines ? 'visible' : 'auto',
              whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
              wordBreak: wrapLines ? 'break-word' : 'normal',
              overflowWrap: wrapLines ? 'anywhere' : 'normal',
            }}
          >
            {renderCodeContent(
              cell.text,
              cell.type,
              cell.segments,
              palette,
              searchQuery,
              isCurrentSearchLine
            )}
            {cell.hasNewline === false && renderNoNewlineIndicator()}
          </Box>
        </Box>
      </>
    );
  };

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        border: `1px solid ${palette.border}`,
        borderRadius: `${theme.shape.borderRadius}px`,
        backgroundColor: palette.surfaceBg,
        color: palette.codeText,
        overflow: 'hidden',
        height: height ?? 'auto',
      }}
    >
      {/* GitHub-style file diff header bar */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 1,
          px: 1.5,
          py: 0.75,
          backgroundColor: palette.headerBg,
          borderBottom: `1px solid ${palette.border}`,
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.5 }}>
          {/* Diffstat: +N -M and 5-block meter */}
          <Box
            role="group"
            sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}
            aria-label={t('translation|{{additions}} additions and {{deletions}} deletions', {
              additions: model.stats.additions,
              deletions: model.stats.deletions,
            })}
          >
            <Typography
              component="span"
              variant="body2"
              sx={{
                fontFamily: MONOSPACE_FONT,
                fontWeight: 600,
                fontSize: '0.75rem',
                fontVariantNumeric: 'tabular-nums',
                color: palette.addAccent,
              }}
            >
              +{model.stats.additions}
            </Typography>
            <Typography
              component="span"
              variant="body2"
              sx={{
                fontFamily: MONOSPACE_FONT,
                fontWeight: 600,
                fontSize: '0.75rem',
                fontVariantNumeric: 'tabular-nums',
                color: palette.removeAccent,
              }}
            >
              −{model.stats.deletions}
            </Typography>
            <Box
              component="span"
              aria-hidden
              sx={{ display: 'inline-flex', alignItems: 'center', gap: '2px', ml: 0.25 }}
            >
              {diffStatBlocks.map((blockType, idx) => (
                <Box
                  key={idx}
                  component="span"
                  sx={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '1px',
                    backgroundColor:
                      blockType === 'add'
                        ? palette.addAccent
                        : blockType === 'remove'
                        ? palette.removeAccent
                        : palette.neutralBlock,
                  }}
                />
              ))}
            </Box>
          </Box>

          {headerExtras}
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75 }}>
          {hasChanges && (
            <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25 }}>
              <Tooltip title={t('translation|Previous change')}>
                <span>
                  <IconButton
                    size="small"
                    onClick={() => handleStepChange(-1)}
                    aria-label={t('translation|Previous change')}
                    disabled={model.stats.changeGroupCount === 0}
                  >
                    <Icon icon="mdi:chevron-up" width="1rem" height="1rem" aria-hidden />
                  </IconButton>
                </span>
              </Tooltip>
              <Typography
                variant="caption"
                sx={{
                  fontVariantNumeric: 'tabular-nums',
                  color: 'text.secondary',
                  minWidth: '3ch',
                  textAlign: 'center',
                }}
              >
                {`${boundedActiveChangeIdx + 1}/${model.stats.changeGroupCount}`}
              </Typography>
              <Tooltip title={t('translation|Next change')}>
                <span>
                  <IconButton
                    size="small"
                    onClick={() => handleStepChange(1)}
                    aria-label={t('translation|Next change')}
                    disabled={model.stats.changeGroupCount === 0}
                  >
                    <Icon icon="mdi:chevron-down" width="1rem" height="1rem" aria-hidden />
                  </IconButton>
                </span>
              </Tooltip>
            </Box>
          )}

          <ToggleButtonGroup
            size="small"
            exclusive
            value={viewMode}
            onChange={(_e, next: DiffViewMode | null) => {
              if (next) {
                pendingScrollRowIndexRef.current = null;
                setViewMode(next);
                setScrollTop(0);
                if (scrollContainerRef.current) {
                  scrollContainerRef.current.scrollTop = 0;
                }
              }
            }}
            aria-label={t('translation|Diff view mode')}
            sx={{
              '& .MuiToggleButton-root': {
                py: 0.25,
                px: 1,
                fontSize: '0.75rem',
                textTransform: 'none',
                gap: 0.5,
              },
            }}
          >
            <ToggleButton value="split" aria-label={t('translation|Split')}>
              <Icon icon="mdi:view-split-vertical" width="0.95rem" height="0.95rem" aria-hidden />
              {t('translation|Split')}
            </ToggleButton>
            <ToggleButton value="unified" aria-label={t('translation|Unified')}>
              <Icon icon="mdi:view-sequential" width="0.95rem" height="0.95rem" aria-hidden />
              {t('translation|Unified')}
            </ToggleButton>
          </ToggleButtonGroup>

          {hasChanges && (hasCollapsedGaps || expandAll) && (
            <Tooltip
              title={
                expandAll
                  ? t('translation|Collapse unchanged lines')
                  : t('translation|Show all lines')
              }
            >
              <IconButton
                size="small"
                onClick={handleToggleExpandAll}
                aria-label={
                  expandAll
                    ? t('translation|Collapse unchanged lines')
                    : t('translation|Show all lines')
                }
                aria-pressed={expandAll}
                color={expandAll ? 'primary' : 'default'}
              >
                <Icon
                  icon={expandAll ? 'mdi:unfold-less-horizontal' : 'mdi:unfold-more-horizontal'}
                  width="1.05rem"
                  height="1.05rem"
                  aria-hidden
                />
              </IconButton>
            </Tooltip>
          )}

          <Tooltip title={t('translation|Wrap lines')}>
            <IconButton
              size="small"
              onClick={() => setWrapLines(prev => !prev)}
              aria-label={t('translation|Wrap lines')}
              aria-pressed={wrapLines}
              color={wrapLines ? 'primary' : 'default'}
            >
              <Icon icon="mdi:wrap" width="1.05rem" height="1.05rem" aria-hidden />
            </IconButton>
          </Tooltip>

          <Tooltip title={t('translation|Search in diff')}>
            <IconButton
              size="small"
              onClick={() => {
                setSearchOpen(prev => {
                  const next = !prev;
                  if (!next) {
                    pendingScrollRowIndexRef.current = null;
                    setSearchQuery('');
                    setActiveSearchMatchIdx(0);
                  }
                  return next;
                });
              }}
              aria-label={t('translation|Search in diff')}
              aria-pressed={searchOpen}
              color={searchOpen ? 'primary' : 'default'}
            >
              <Icon icon="mdi:magnify" width="1.05rem" height="1.05rem" aria-hidden />
            </IconButton>
          </Tooltip>

          <Tooltip title={copied ? t('translation|Copied!') : t('translation|Copy diff')}>
            <IconButton
              size="small"
              onClick={handleCopyDiff}
              aria-label={copied ? t('translation|Copied!') : t('translation|Copy diff')}
            >
              <Icon
                icon={copied ? 'mdi:check' : 'mdi:content-copy'}
                width="1rem"
                height="1rem"
                color={copied ? palette.addAccent : undefined}
                aria-hidden
              />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      {/* Collapsible search bar */}
      {searchOpen && (
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            px: 1.5,
            py: 0.75,
            backgroundColor: palette.headerBg,
            borderBottom: `1px solid ${palette.border}`,
          }}
        >
          <TextField
            size="small"
            value={searchQuery}
            onChange={e => handleSearchChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleStepSearchMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape') {
                pendingScrollRowIndexRef.current = null;
                setSearchOpen(false);
                setSearchQuery('');
                setActiveSearchMatchIdx(0);
              }
            }}
            placeholder={t('translation|Find in diff...')}
            inputProps={{ 'aria-label': t('translation|Find in diff') }}
            sx={{ minWidth: '240px', maxWidth: '360px', flexGrow: 1 }}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <Icon icon="mdi:magnify" width="1rem" height="1rem" aria-hidden />
                </InputAdornment>
              ),
            }}
          />
          {searchQuery.trim() && (
            <Typography
              variant="caption"
              sx={{ fontVariantNumeric: 'tabular-nums', color: 'text.secondary' }}
            >
              {searchMatches.length > 0
                ? t('translation|{{current}} of {{total}}', {
                    current: boundedSearchMatchIdx + 1,
                    total: searchMatches.length,
                  })
                : t('translation|No matches')}
            </Typography>
          )}
          <IconButton
            size="small"
            onClick={() => handleStepSearchMatch(-1)}
            disabled={searchMatches.length === 0}
            aria-label={t('translation|Previous match')}
          >
            <Icon icon="mdi:chevron-up" width="1rem" height="1rem" aria-hidden />
          </IconButton>
          <IconButton
            size="small"
            onClick={() => handleStepSearchMatch(1)}
            disabled={searchMatches.length === 0}
            aria-label={t('translation|Next match')}
          >
            <Icon icon="mdi:chevron-down" width="1rem" height="1rem" aria-hidden />
          </IconButton>
          <IconButton
            size="small"
            onClick={() => {
              pendingScrollRowIndexRef.current = null;
              setSearchOpen(false);
              setSearchQuery('');
              setActiveSearchMatchIdx(0);
            }}
            aria-label={t('translation|Close search')}
          >
            <Icon icon="mdi:close" width="1rem" height="1rem" aria-hidden />
          </IconButton>
        </Box>
      )}

      {/* Side labels bar */}
      {(originalLabel || modifiedLabel || onSwapSides) && (
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            backgroundColor: palette.labelBg,
            borderBottom: `1px solid ${palette.border}`,
          }}
        >
          {viewMode === 'split' ? (
            <>
              <Box
                sx={{
                  flex: 1,
                  minWidth: 0,
                  px: 1.5,
                  py: 0.6,
                  borderRight: `1px solid ${palette.border}`,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 0.75,
                }}
              >
                <Box
                  component="span"
                  aria-hidden
                  sx={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    flexShrink: 0,
                    backgroundColor: palette.removeAccent,
                  }}
                />
                <Typography
                  variant="body2"
                  sx={{
                    fontFamily: MONOSPACE_FONT,
                    fontSize: '0.75rem',
                    fontWeight: 600,
                    color: palette.codeText,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {originalLabel}
                </Typography>
              </Box>
              <Box
                sx={{
                  flex: 1,
                  minWidth: 0,
                  px: 1.5,
                  py: 0.6,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 0.75,
                }}
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
                  <Box
                    component="span"
                    aria-hidden
                    sx={{
                      width: '8px',
                      height: '8px',
                      borderRadius: '50%',
                      flexShrink: 0,
                      backgroundColor: palette.addAccent,
                    }}
                  />
                  <Typography
                    variant="body2"
                    sx={{
                      fontFamily: MONOSPACE_FONT,
                      fontSize: '0.75rem',
                      fontWeight: 600,
                      color: palette.codeText,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {modifiedLabel}
                  </Typography>
                </Box>
                {onSwapSides && (
                  <Tooltip title={t('translation|Swap sides')}>
                    <IconButton
                      size="small"
                      onClick={onSwapSides}
                      aria-label={t('translation|Swap sides')}
                    >
                      <Icon icon="mdi:swap-horizontal" width="1rem" height="1rem" aria-hidden />
                    </IconButton>
                  </Tooltip>
                )}
              </Box>
            </>
          ) : (
            <Box
              sx={{
                flex: 1,
                px: 1.5,
                py: 0.6,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 1,
              }}
            >
              <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
                {originalLabel && (
                  <Typography
                    variant="body2"
                    sx={{
                      fontFamily: MONOSPACE_FONT,
                      fontSize: '0.75rem',
                      fontWeight: 600,
                      color: palette.removeAccent,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    − {originalLabel}
                  </Typography>
                )}
                {originalLabel && modifiedLabel && (
                  <Typography variant="body2" sx={{ color: 'text.secondary', fontSize: '0.75rem' }}>
                    →
                  </Typography>
                )}
                {modifiedLabel && (
                  <Typography
                    variant="body2"
                    sx={{
                      fontFamily: MONOSPACE_FONT,
                      fontSize: '0.75rem',
                      fontWeight: 600,
                      color: palette.addAccent,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    + {modifiedLabel}
                  </Typography>
                )}
              </Box>
              {onSwapSides && (
                <Tooltip title={t('translation|Swap sides')}>
                  <IconButton
                    size="small"
                    onClick={onSwapSides}
                    aria-label={t('translation|Swap sides')}
                  >
                    <Icon icon="mdi:swap-horizontal" width="1rem" height="1rem" aria-hidden />
                  </IconButton>
                </Tooltip>
              )}
            </Box>
          )}
        </Box>
      )}

      {/* Diff body or identical empty state */}
      {!showTable ? (
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 1,
            px: 2,
            py: 2.5,
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Icon
              icon="mdi:check-circle"
              width="1.15rem"
              height="1.15rem"
              color={palette.addAccent}
              aria-hidden
            />
            <Typography variant="body2" color="text.secondary">
              {emptyMessage || t('translation|No differences to display')}
            </Typography>
          </Box>
          {diffLines.length > 0 && (
            <Button
              size="small"
              variant="outlined"
              onClick={() => {
                setScrollTop(0);
                setShowFullWhenIdentical(true);
              }}
            >
              {t('translation|Show full YAML')}
            </Button>
          )}
        </Box>
      ) : (
        <Box
          ref={scrollContainerRef}
          data-testid="diff-scroll-container"
          tabIndex={isScrollableViewport ? 0 : undefined}
          role={isScrollableViewport ? 'region' : undefined}
          aria-label={isScrollableViewport ? t('translation|Diff content') : undefined}
          onScroll={e => {
            if (isVirtualized) {
              setScrollTop(e.currentTarget.scrollTop);
            }
          }}
          sx={{
            flexGrow: 1,
            minHeight: 0,
            maxHeight: effectiveMaxHeight,
            overflow: 'auto',
          }}
        >
          {!hasChanges && showFullWhenIdentical && (
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                px: 1.5,
                py: 0.5,
                backgroundColor: palette.hunkBg,
                borderBottom: `1px solid ${palette.border}`,
              }}
            >
              <Typography variant="caption" sx={{ color: palette.hunkText }}>
                {emptyMessage || t('translation|No differences to display')}
              </Typography>
              <Button
                size="small"
                onClick={() => {
                  setScrollTop(0);
                  setShowFullWhenIdentical(false);
                }}
              >
                {t('translation|Hide full YAML')}
              </Button>
            </Box>
          )}
          <Box
            component="table"
            aria-label={t('translation|Resource YAML diff')}
            aria-rowcount={isVirtualized ? activeItems.length + 1 : undefined}
            sx={{
              width: '100%',
              borderCollapse: 'collapse',
              tableLayout: viewMode === 'split' ? 'fixed' : 'auto',
            }}
          >
            {viewMode === 'split' ? (
              <colgroup>
                <col style={{ width: '48px' }} />
                <col style={{ width: '20px' }} />
                <col style={{ width: 'calc(50% - 68px)' }} />
                <col style={{ width: '48px' }} />
                <col style={{ width: '20px' }} />
                <col style={{ width: 'calc(50% - 68px)' }} />
              </colgroup>
            ) : (
              <colgroup>
                <col style={{ width: '48px' }} />
                <col style={{ width: '48px' }} />
                <col style={{ width: '20px' }} />
                <col />
              </colgroup>
            )}
            <Box
              component="thead"
              sx={{
                '& th': {
                  p: 0,
                  border: 0,
                  height: 0,
                  lineHeight: 0,
                  fontSize: 0,
                },
              }}
            >
              {viewMode === 'split' ? (
                <tr aria-rowindex={isVirtualized ? 1 : undefined}>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} line number', { side: origSideLabel })}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} change', { side: origSideLabel })}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} content', { side: origSideLabel })}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} line number', { side: modSideLabel })}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} change', { side: modSideLabel })}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} content', { side: modSideLabel })}
                    </Box>
                  </th>
                </tr>
              ) : (
                <tr aria-rowindex={isVirtualized ? 1 : undefined}>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} line number', { side: origSideLabel })}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|{{side}} line number', { side: modSideLabel })}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|Line change')}
                    </Box>
                  </th>
                  <th scope="col">
                    <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                      {t('translation|Code')}
                    </Box>
                  </th>
                </tr>
              )}
            </Box>
            <tbody>
              {topSpacerHeight > 0 && (
                <tr aria-hidden="true" style={{ height: `${topSpacerHeight}px` }}>
                  <td
                    colSpan={viewMode === 'split' ? 6 : 4}
                    style={{ padding: 0, border: 0, height: `${topSpacerHeight}px` }}
                  />
                </tr>
              )}
              {visibleItems.map((item, visibleOffset) => {
                const itemIndex = startIndex + visibleOffset;
                const itemKey = getViewItemKey(item, viewMode);

                if (item.kind === 'gap') {
                  return renderGapRow(item, viewMode === 'split' ? 6 : 4, itemIndex);
                }

                if (item.kind === 'row') {
                  const isActiveHunk =
                    hasChanges &&
                    item.changeGroupIndex !== null &&
                    item.changeGroupIndex === boundedActiveChangeIdx;
                  const isCurrentSearchLine = currentSearchMatchKey === itemKey;

                  return (
                    <Box
                      component="tr"
                      key={itemKey}
                      data-testid="diff-split-row"
                      aria-rowindex={isVirtualized ? itemIndex + 2 : undefined}
                      ref={(el: HTMLTableRowElement | null) =>
                        setRenderedRowRef(itemIndex, itemKey, el)
                      }
                      sx={{
                        boxShadow: isActiveHunk
                          ? `inset 3px 0 0 ${palette.activeHunkRing}`
                          : undefined,
                        '&:hover': {
                          backgroundColor: palette.rowHoverBg,
                        },
                      }}
                    >
                      {renderSplitCell(item.left, isCurrentSearchLine, true)}
                      {renderSplitCell(item.right, isCurrentSearchLine, false)}
                    </Box>
                  );
                }

                const { line } = item;
                const isActiveHunk =
                  hasChanges &&
                  item.changeGroupIndex !== null &&
                  item.changeGroupIndex === boundedActiveChangeIdx;
                const isCurrentSearchLine = currentSearchMatchKey === itemKey;

                const rowBg =
                  line.type === 'add'
                    ? palette.addBg
                    : line.type === 'remove'
                    ? palette.removeBg
                    : 'transparent';
                const gutterBg =
                  line.type === 'add'
                    ? palette.addGutterBg
                    : line.type === 'remove'
                    ? palette.removeGutterBg
                    : 'transparent';
                const marker = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
                const markerColor =
                  line.type === 'add'
                    ? palette.addAccent
                    : line.type === 'remove'
                    ? palette.removeAccent
                    : palette.gutterText;

                return (
                  <Box
                    component="tr"
                    key={itemKey}
                    data-testid="diff-unified-row"
                    aria-rowindex={isVirtualized ? itemIndex + 2 : undefined}
                    ref={(el: HTMLTableRowElement | null) =>
                      setRenderedRowRef(itemIndex, itemKey, el)
                    }
                    sx={{
                      boxShadow: isActiveHunk
                        ? `inset 3px 0 0 ${palette.activeHunkRing}`
                        : undefined,
                      '&:hover': {
                        backgroundColor: palette.rowHoverBg,
                      },
                    }}
                  >
                    <Box
                      component="td"
                      data-old-line={line.oldLineNumber ?? ''}
                      sx={{
                        width: '48px',
                        minWidth: '48px',
                        px: 1,
                        textAlign: 'right',
                        verticalAlign: 'top',
                        fontFamily: MONOSPACE_FONT,
                        fontSize: '0.75rem',
                        lineHeight: '20px',
                        fontVariantNumeric: 'tabular-nums',
                        color: palette.gutterText,
                        backgroundColor: gutterBg,
                        borderRight: `1px solid ${palette.border}`,
                        userSelect: 'none',
                      }}
                    >
                      {line.oldLineNumber ?? ''}
                    </Box>
                    <Box
                      component="td"
                      data-new-line={line.newLineNumber ?? ''}
                      sx={{
                        width: '48px',
                        minWidth: '48px',
                        px: 1,
                        textAlign: 'right',
                        verticalAlign: 'top',
                        fontFamily: MONOSPACE_FONT,
                        fontSize: '0.75rem',
                        lineHeight: '20px',
                        fontVariantNumeric: 'tabular-nums',
                        color: palette.gutterText,
                        backgroundColor: gutterBg,
                        borderRight: `1px solid ${palette.border}`,
                        userSelect: 'none',
                      }}
                    >
                      {line.newLineNumber ?? ''}
                    </Box>
                    <Box
                      component="td"
                      sx={{
                        width: '20px',
                        minWidth: '20px',
                        textAlign: 'center',
                        verticalAlign: 'top',
                        fontFamily: MONOSPACE_FONT,
                        fontSize: '0.75rem',
                        lineHeight: '20px',
                        fontWeight: line.type === 'context' ? 400 : 700,
                        color: markerColor,
                        backgroundColor: rowBg,
                        userSelect: 'none',
                      }}
                    >
                      <Box component="span" aria-hidden="true">
                        {marker}
                      </Box>
                      <Box component="span" sx={VISUALLY_HIDDEN_SX}>
                        {getChangeLabel(line.type)}
                      </Box>
                    </Box>
                    <Box
                      component="td"
                      sx={{
                        pr: 1.5,
                        py: 0,
                        verticalAlign: 'top',
                        fontFamily: MONOSPACE_FONT,
                        fontSize: '0.75rem',
                        lineHeight: '20px',
                        color: palette.codeText,
                        backgroundColor: rowBg,
                        whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
                        wordBreak: wrapLines ? 'break-word' : 'normal',
                        overflowWrap: wrapLines ? 'anywhere' : 'normal',
                      }}
                    >
                      {renderCodeContent(
                        line.text,
                        line.type,
                        item.segments,
                        palette,
                        searchQuery,
                        isCurrentSearchLine
                      )}
                      {line.hasNewline === false && renderNoNewlineIndicator()}
                    </Box>
                  </Box>
                );
              })}
              {bottomSpacerHeight > 0 && (
                <tr aria-hidden="true" style={{ height: `${bottomSpacerHeight}px` }}>
                  <td
                    colSpan={viewMode === 'split' ? 6 : 4}
                    style={{ padding: 0, border: 0, height: `${bottomSpacerHeight}px` }}
                  />
                </tr>
              )}
            </tbody>
          </Box>
        </Box>
      )}
    </Box>
  );
}
