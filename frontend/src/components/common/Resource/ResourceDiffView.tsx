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
  type DiffLineType,
  formatUnifiedPatch,
  type InlineSegment,
  mergeTokensWithSegments,
  prepareAnnotatedDiff,
  type SplitDiffCell,
  tokenizeYamlLine,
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
    const regex = new RegExp(escaped, 'gi');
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

  const changeRowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const searchRowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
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
  const effectiveExpandedGapIds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return expandedGapIds;
    }
    const next = new Set(expandedGapIds);
    for (const item of rawModel.unifiedItems) {
      if (item.kind === 'gap' && item.lines.some(l => l.text.toLowerCase().includes(q))) {
        next.add(item.id);
      }
    }
    return next;
  }, [expandedGapIds, rawModel.unifiedItems, searchQuery]);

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

  const searchMatchKeys = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return [] as string[];
    }
    const keys: string[] = [];
    if (viewMode === 'unified') {
      model.unifiedItems.forEach(item => {
        if (item.kind === 'line' && item.line.text.toLowerCase().includes(q)) {
          keys.push(`u-${item.index}`);
        }
      });
    } else {
      model.splitItems.forEach(item => {
        if (item.kind === 'row') {
          const leftMatch = item.left?.text.toLowerCase().includes(q);
          const rightMatch = item.right?.text.toLowerCase().includes(q);
          if (leftMatch || rightMatch) {
            keys.push(`s-${item.index}`);
          }
        }
      });
    }
    return keys;
  }, [model.splitItems, model.unifiedItems, searchQuery, viewMode]);

  const boundedActiveChangeIdx =
    model.stats.changeGroupCount > 0
      ? Math.min(activeChangeIdx, model.stats.changeGroupCount - 1)
      : 0;

  const boundedSearchMatchIdx =
    searchMatchKeys.length > 0 ? Math.min(activeSearchMatchIdx, searchMatchKeys.length - 1) : 0;

  const searchMatchSet = useMemo(() => new Set(searchMatchKeys), [searchMatchKeys]);

  const currentSearchMatchKey =
    searchMatchKeys.length > 0 ? searchMatchKeys[boundedSearchMatchIdx] : null;

  const diffStatBlocks = useMemo(
    () => getDiffStatBlocks(model.stats.additions, model.stats.deletions),
    [model.stats.additions, model.stats.deletions]
  );

  const scrollToChangeGroup = useCallback((groupIdx: number) => {
    const row = changeRowRefs.current.get(groupIdx);
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, []);

  const handleStepChange = useCallback(
    (delta: number) => {
      if (model.stats.changeGroupCount === 0) {
        return;
      }
      const nextIdx =
        (boundedActiveChangeIdx + delta + model.stats.changeGroupCount) %
        model.stats.changeGroupCount;
      setActiveChangeIdx(nextIdx);
      scrollToChangeGroup(nextIdx);
    },
    [boundedActiveChangeIdx, model.stats.changeGroupCount, scrollToChangeGroup]
  );

  const handleStepSearchMatch = useCallback(
    (delta: number) => {
      if (searchMatchKeys.length === 0) {
        return;
      }
      const nextIdx =
        (boundedSearchMatchIdx + delta + searchMatchKeys.length) % searchMatchKeys.length;
      setActiveSearchMatchIdx(nextIdx);
      const row = searchRowRefs.current.get(searchMatchKeys[nextIdx]);
      if (row && typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    },
    [boundedSearchMatchIdx, searchMatchKeys]
  );

  const handleExpandGap = useCallback((gapId: string) => {
    setExpandedGapIds(prev => {
      const next = new Set(prev);
      next.add(gapId);
      return next;
    });
  }, []);

  const handleToggleExpandAll = useCallback(() => {
    setExpandAll(prev => {
      const next = !prev;
      if (!next) {
        setExpandedGapIds(new Set());
      }
      return next;
    });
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

  const setChangeRowRef = useCallback(
    (groupIdx: number | null, isStart: boolean, el: HTMLTableRowElement | null) => {
      if (groupIdx !== null && isStart) {
        if (el) {
          changeRowRefs.current.set(groupIdx, el);
        } else {
          changeRowRefs.current.delete(groupIdx);
        }
      }
    },
    []
  );

  const setSearchRowRef = useCallback((rowKey: string, el: HTMLTableRowElement | null) => {
    if (el) {
      searchRowRefs.current.set(rowKey, el);
    } else {
      searchRowRefs.current.delete(rowKey);
    }
  }, []);

  const renderGapRow = (gap: DiffGap, colSpan: number) => (
    <Box
      component="tr"
      key={gap.id}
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
          {marker}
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
                setViewMode(next);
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
            onChange={e => {
              setSearchQuery(e.target.value);
              setActiveSearchMatchIdx(0);
            }}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleStepSearchMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape') {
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
              {searchMatchKeys.length > 0
                ? t('translation|{{current}} of {{total}}', {
                    current: boundedSearchMatchIdx + 1,
                    total: searchMatchKeys.length,
                  })
                : t('translation|No matches')}
            </Typography>
          )}
          <IconButton
            size="small"
            onClick={() => handleStepSearchMatch(-1)}
            disabled={searchMatchKeys.length === 0}
            aria-label={t('translation|Previous match')}
          >
            <Icon icon="mdi:chevron-up" width="1rem" height="1rem" aria-hidden />
          </IconButton>
          <IconButton
            size="small"
            onClick={() => handleStepSearchMatch(1)}
            disabled={searchMatchKeys.length === 0}
            aria-label={t('translation|Next match')}
          >
            <Icon icon="mdi:chevron-down" width="1rem" height="1rem" aria-hidden />
          </IconButton>
          <IconButton
            size="small"
            onClick={() => {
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
            <Button size="small" variant="outlined" onClick={() => setShowFullWhenIdentical(true)}>
              {t('translation|Show full YAML')}
            </Button>
          )}
        </Box>
      ) : (
        <Box
          sx={{
            flexGrow: 1,
            minHeight: 0,
            maxHeight,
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
              <Button size="small" onClick={() => setShowFullWhenIdentical(false)}>
                {t('translation|Hide full YAML')}
              </Button>
            </Box>
          )}
          <Box
            component="table"
            aria-label={t('translation|Resource YAML diff')}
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
            <tbody>
              {viewMode === 'split'
                ? model.splitItems.map(item => {
                    if (item.kind === 'gap') {
                      return renderGapRow(item, 6);
                    }
                    const rowKey = `s-${item.index}`;
                    const isActiveHunk =
                      hasChanges &&
                      item.changeGroupIndex !== null &&
                      item.changeGroupIndex === boundedActiveChangeIdx;
                    const isCurrentSearchLine = currentSearchMatchKey === rowKey;
                    const isSearchMatch = searchMatchSet.has(rowKey);

                    return (
                      <Box
                        component="tr"
                        key={rowKey}
                        data-testid="diff-split-row"
                        ref={(el: HTMLTableRowElement | null) => {
                          setChangeRowRef(item.changeGroupIndex, item.isChangeGroupStart, el);
                          if (isSearchMatch) {
                            setSearchRowRef(rowKey, el);
                          }
                        }}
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
                  })
                : model.unifiedItems.map(item => {
                    if (item.kind === 'gap') {
                      return renderGapRow(item, 4);
                    }
                    const { line } = item;
                    const rowKey = `u-${item.index}`;
                    const isActiveHunk =
                      hasChanges &&
                      item.changeGroupIndex !== null &&
                      item.changeGroupIndex === boundedActiveChangeIdx;
                    const isCurrentSearchLine = currentSearchMatchKey === rowKey;
                    const isSearchMatch = searchMatchSet.has(rowKey);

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
                        key={rowKey}
                        data-testid="diff-unified-row"
                        ref={(el: HTMLTableRowElement | null) => {
                          setChangeRowRef(item.changeGroupIndex, item.isChangeGroupStart, el);
                          if (isSearchMatch) {
                            setSearchRowRef(rowKey, el);
                          }
                        }}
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
                          {marker}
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
                        </Box>
                      </Box>
                    );
                  })}
            </tbody>
          </Box>
        </Box>
      )}
    </Box>
  );
}
