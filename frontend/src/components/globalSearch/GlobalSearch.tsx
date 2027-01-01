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
import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import { useTheme } from '@mui/material/styles';
import TextField from '@mui/material/TextField';
import useMediaQuery from '@mui/material/useMediaQuery';
import React, { lazy, Suspense, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatShortcutKey, useShortcut, useShortcutKey } from '../../lib/useShortcut';
import { Delayed } from './Delayed';

const LazySearchContent = lazy(async () => {
  return import('./GlobalSearchContent').then(it => ({ default: it.GlobalSearchContent }));
});

const SEARCH_MAX_WIDTH = 500;

/**
 * The `GlobalSearch` component provides a search functionality
 * It can be rendered as either an icon button or a text field based on the `isIconButton` prop.
 *
 * @param props.isIconButton - Determines if the search should be displayed as an icon button or a text field.
 */
export function GlobalSearch({ isIconButton }: { isIconButton?: boolean }) {
  const theme = useTheme();
  const smallBreakpoint = useMediaQuery(theme.breakpoints.down('md'));
  const { t } = useTranslation();
  const [focused, setFocused] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Unconditional close for Escape key or selecting an item
  const closeSearch = () => {
    setFocused(false);
    setPlaceholderValue('');
  };

  // Bubbling blur handler to detect when focus completely leaves the search widget
  const handleContainerBlur = (e: React.FocusEvent) => {
    if (containerRef.current && !containerRef.current.contains(e.relatedTarget as Node)) {
      closeSearch();
    }
  };

  const searchShortcutKey = useShortcutKey('GLOBAL_SEARCH');

  useShortcut('GLOBAL_SEARCH', e => {
    e.stopPropagation();
    setFocused(true);
  });

  // If search is not focused, display this placeholder
  const [placeholderValue, setPlaceholderValue] = useState('');
  const iconSize = isIconButton ? 24 : 18;
  const textFieldPlaceholder = smallBreakpoint ? (
    <IconButton
      size="medium"
      color={isIconButton ? 'inherit' : undefined}
      sx={
        isIconButton
          ? undefined
          : {
              borderRadius: '4px',
              fontSize: '1rem',
              fontFamily: theme.typography.fontFamily,
              color: theme.palette.text.secondary,
              border: '1px solid',
              borderColor: theme.palette.divider,
              background: theme.palette.background.default,
              '&:hover': { background: theme.palette.background.muted },
            }
      }
      onClick={() => setFocused(true)}
      aria-label={isIconButton ? t('Search') : undefined}
    >
      <Icon
        icon="mdi:search"
        width={iconSize}
        height={iconSize}
        color={isIconButton ? undefined : theme.palette.text.primary}
      />
      {!isIconButton && <Box mx={1}>{t('Search')}</Box>}
    </IconButton>
  ) : (
    <TextField
      fullWidth
      onFocus={() => setFocused(true)}
      size="small"
      variant="outlined"
      placeholder={t('Search')}
      InputProps={{
        sx: theme => ({
          background: theme.palette.background.default,
        }),
        startAdornment: (
          <InputAdornment position="start" sx={{ pointerEvents: 'none' }}>
            <Icon
              icon="mdi:search"
              width={18}
              height={18}
              color={theme.palette.text.primary}
              aria-hidden
            />
          </InputAdornment>
        ),
        endAdornment: (
          <Box
            display="flex"
            flexShrink={0}
            gap={0.5}
            sx={{ color: theme.palette.navbar.searchHint, pointerEvents: 'none' }}
          >
            <Trans
              i18nKey="Press<1>{{shortcut}}</1>to search"
              values={{ shortcut: formatShortcutKey(searchShortcutKey) }}
            >
              Press
              <Box
                component="kbd"
                sx={theme => ({
                  fontSize: '12px',
                  fontFamily: 'monospace',
                  border: '1px solid',
                  borderRadius: '4px',
                  borderColor: theme.palette.divider,
                  lineHeight: 1,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minWidth: '24px',
                  height: '24px',
                  px: 0.5,
                })}
              >
                {'{{shortcut}}'}
              </Box>
              to search
            </Trans>
          </Box>
        ),
      }}
    />
  );

  // Fallback while search is lazy loaded
  const searchFallback = (
    <TextField
      fullWidth
      size="small"
      variant="outlined"
      placeholder={t('Search resources, pages, clusters by name')}
      InputProps={{
        sx: theme => ({ background: theme.palette.background.default }),
        autoFocus: true,
        value: placeholderValue,
        onChange: e => {
          setPlaceholderValue(e.target.value);
        },
        endAdornment: (
          <>
            <Delayed display="flex" mr={1}>
              <CircularProgress size="16px" />
            </Delayed>
          </>
        ),
      }}
    />
  );

  return (
    <Box
      ref={containerRef}
      onBlur={handleContainerBlur}
      onKeyDown={e => {
        if (focused && e.key === 'Escape' && !e.nativeEvent.isComposing) {
          e.stopPropagation();
          closeSearch();
        }
      }}
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexGrow: 1,
        px: 2,
        mx: 'auto',

        ...(isIconButton
          ? {
              // icon shouldn't grow and no paddings/margins
              flexGrow: undefined,
              px: undefined,
              mx: undefined,
            }
          : {}),

        ...(smallBreakpoint
          ? {
              // on small breakpoint we should center it instead of growing
              flexGrow: undefined,
            }
          : {}),

        ...(smallBreakpoint && focused
          ? {
              // display container that covers the whole top bar
              flexGrow: 1,
              position: 'absolute',
              height: '100%',
              width: '100%',
              left: 0,
              right: 0,
              background: theme.palette.navbar.background,
              zIndex: 1,
            }
          : {}),
      }}
    >
      <Box
        sx={{
          maxWidth: SEARCH_MAX_WIDTH + 'px',
          flexGrow: 1,
          marginLeft: 'auto',
          marginRight: 'auto',
        }}
      >
        {focused ? (
          <Suspense fallback={searchFallback}>
            <LazySearchContent
              onClose={closeSearch}
              defaultValue={placeholderValue}
              maxWidth={SEARCH_MAX_WIDTH}
            />
          </Suspense>
        ) : (
          textFieldPlaceholder
        )}
      </Box>
    </Box>
  );
}
