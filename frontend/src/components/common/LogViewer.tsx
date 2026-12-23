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

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import DialogContent from '@mui/material/DialogContent';
import Grid from '@mui/material/Grid';
import InputBase from '@mui/material/InputBase';
import Paper from '@mui/material/Paper';
import { alpha, useTheme } from '@mui/material/styles';
import type { ISearchOptions, SearchAddon } from '@xterm/addon-search';
import type { Terminal as XTerminal } from '@xterm/xterm';
import _ from 'lodash';
import { useSnackbar } from 'notistack';
import React, { ReactNode, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useShortcut } from '../../lib/useShortcut';
import ActionButton from './ActionButton';
import { Dialog, DialogProps } from './Dialog';
import {
  getLoadedXtermWithSearch,
  loadXtermWithSearch,
  useXtermLoadErrorHandler,
  XtermWithSearchModules,
} from './loadXterm';
import { getXtermTheme } from './xtermTheme';

export interface LogViewerProps extends DialogProps {
  logs: string[];
  title?: string;
  downloadName?: string;
  onClose: () => void;
  topActions?: ReactNode[];
  open: boolean;
  xtermRef?: React.MutableRefObject<XTerminal | null>;
  /** Replaces the initial log write after xterm is open and available on xtermRef. */
  onTerminalReady?: () => void;
  /**
   * @description This is a callback function that is called when the user clicks on the reconnect button.
   * @returns void
   */
  handleReconnect?: () => void;
  /**
   * @description This is a boolean that determines whether the reconnect button should be shown or not.
   */
  showReconnectButton?: boolean;
  /** Don't render in the dialog */
  noDialog?: boolean;
}

export function LogViewer(props: LogViewerProps) {
  const {
    logs,
    title = '',
    downloadName = 'log',
    xtermRef: outXtermRef,
    onTerminalReady,
    onClose,
    topActions = [],
    handleReconnect,
    showReconnectButton = false,
    ...other
  } = props;
  const { t } = useTranslation();
  const { enqueueSnackbar } = useSnackbar();
  const onXtermLoadError = useXtermLoadErrorHandler();
  const muiTheme = useTheme();
  const xtermTheme = React.useMemo(() => getXtermTheme(muiTheme), [muiTheme]);
  const xtermThemeRef = React.useRef(xtermTheme);
  xtermThemeRef.current = xtermTheme;
  const logsRef = React.useRef(logs);
  logsRef.current = logs;
  const onTerminalReadyRef = React.useRef(onTerminalReady);
  onTerminalReadyRef.current = onTerminalReady;
  const xtermRef = React.useRef<XTerminal | null>(null);
  const fitAddonRef = React.useRef<any>(null);
  const searchAddonRef = React.useRef<any>(null);
  const [terminalContainerRef, setTerminalContainerRef] = React.useState<HTMLElement | null>(null);
  const [isTerminalReady, setIsTerminalReady] = React.useState(false);
  const [showSearch, setShowSearch] = React.useState(false);

  useShortcut('LOG_VIEWER_SEARCH', () => {
    setShowSearch(true);
  });

  function downloadLog() {
    // Cuts off the last 5 digits of the timestamp to remove the milliseconds
    const time = new Date().toISOString().replace(/:/g, '-').slice(0, -5);

    // Strip the reconnect banners the log stream injects, in any language. They start with a
    // separating newline and a color, which a pod's log records never do, after the "[pod] "
    // prefix in the all pods view.
    const cleanLogs = logs.filter(line => !/^(?:\[[^\]]+\] )?\n\x1b\[3[123]m/.test(line));

    const element = document.createElement('a');
    const file = new Blob(cleanLogs, { type: 'text/plain' });
    element.href = URL.createObjectURL(file);
    element.download = `${downloadName}_${time}.txt`;
    // Required for FireFox
    document.body.appendChild(element);
    element.click();
    document.body.removeChild(element);
    URL.revokeObjectURL(element.href);
  }

  /** Reads back what's actually rendered in the terminal, so filtering/formatting applied by callers (e.g. severity filters) is preserved in the copy. Falls back to the raw logs if the terminal isn't available. */
  function getRenderedLogsText() {
    const buffer = xtermRef.current?.buffer?.active;
    if (!buffer) {
      return logs.join('');
    }

    // Rows below the cursor are the unused viewport unless they hold text (for
    // example after a cursor-up escape), so extend to the last populated row but
    // never stop before the cursor row, which keeps a trailing newline.
    let lastRow = buffer.baseY + buffer.cursorY;
    for (let i = buffer.length - 1; i > lastRow; i--) {
      if (buffer.getLine(i)?.translateToString(true)) {
        lastRow = i;
        break;
      }
    }

    const lines: string[] = [];
    for (let i = 0; i <= lastRow; i++) {
      const line = buffer.getLine(i);
      // Only trim the last physical row of a logical line so spaces at a wrap
      // boundary survive when the rows are joined back together.
      const continuesOnNextRow = buffer.getLine(i + 1)?.isWrapped ?? false;
      const text = line?.translateToString(!continuesOnNextRow) ?? '';
      if (line?.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }

    return lines.join('\n');
  }

  async function copyLogs() {
    const text = getRenderedLogsText();

    if (!navigator.clipboard) {
      console.error(
        'Failed to copy logs to clipboard: navigator.clipboard is unavailable (Headlamp is likely being served over an insecure, non-HTTPS connection).'
      );
      enqueueSnackbar(
        t(
          'translation|Clipboard is not available. This can happen when Headlamp is served over an insecure (non-HTTPS) connection.'
        ),
        { variant: 'error' }
      );
      return;
    }

    try {
      await navigator.clipboard.writeText(text);
      enqueueSnackbar(t('translation|Copied to clipboard'), { variant: 'success' });
    } catch (err) {
      console.error('Failed to copy logs to clipboard:', err);
      enqueueSnackbar(t('translation|Failed to copy to clipboard'), { variant: 'error' });
    }
  }

  React.useEffect(() => {
    if (!terminalContainerRef || !!xtermRef.current) {
      return;
    }

    let cancelled = false;
    const fitTerminal = () => {
      // A hidden viewer, such as a minimized one, has no size to fit to.
      if (terminalContainerRef.clientWidth > 0) {
        fitAddonRef.current?.fit();
      }
    };
    // Panels animate when they change size, so wait for the final one. Fitting to a narrower size
    // on the way can wrap the logs into more rows than the scrollback holds, losing old lines.
    const fitSettledSize = _.debounce(fitTerminal, 100);
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fitSettledSize);

    const initTerminal = ({
      Terminal: XTerminal,
      FitAddon,
      SearchAddon,
    }: XtermWithSearchModules) => {
      if (cancelled || xtermRef.current) {
        return;
      }

      fitAddonRef.current = new FitAddon();
      searchAddonRef.current = new SearchAddon();

      const xterm = new XTerminal({
        cursorStyle: 'bar',
        scrollback: 10000,
        rows: 30, // initial rows before fit
        lineHeight: 1.21,
        allowProposedApi: true,
        theme: xtermThemeRef.current,
      });
      // xterm's clear() keeps the cursor's line and any writes it has queued. Logs can end without
      // a newline, so their last line would run into the next output. A reset sequence drops both.
      xterm.clear = () => xterm.write('\x1bc');
      xtermRef.current = xterm;

      xtermRef.current.loadAddon(fitAddonRef.current);
      xtermRef.current.loadAddon(searchAddonRef.current);
      enableCopyPasteInXterm(xtermRef.current);

      xtermRef.current.open(terminalContainerRef);

      fitTerminal();

      if (outXtermRef) {
        outXtermRef.current = xtermRef.current;
      }

      if (onTerminalReadyRef.current) {
        onTerminalReadyRef.current();
      } else {
        xtermRef.current.write(logsRef.current.join('').replaceAll('\n', '\r\n'));
      }

      resizeObserver?.observe(terminalContainerRef);
      setIsTerminalReady(true);
    };

    const loaded = getLoadedXtermWithSearch();
    if (loaded) {
      initTerminal(loaded);
    } else {
      loadXtermWithSearch().then(initTerminal, error => {
        if (!cancelled) {
          onXtermLoadError(error);
        }
      });
    }

    return function cleanup() {
      cancelled = true;
      resizeObserver?.disconnect();
      fitSettledSize.cancel();
      xtermRef.current?.dispose();
      searchAddonRef.current?.dispose();
      if (outXtermRef && outXtermRef.current === xtermRef.current) {
        outXtermRef.current = null;
      }
      xtermRef.current = null;
    };
  }, [terminalContainerRef, outXtermRef, onXtermLoadError]);

  React.useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.theme = xtermTheme;
    }
  }, [xtermTheme]);

  React.useEffect(() => {
    if (!xtermRef.current) {
      return;
    }

    // We're delegating to external xterm ref.
    if (!!outXtermRef) {
      return;
    }

    xtermRef.current?.clear();
    xtermRef.current?.write(getJointLogs());

    return function cleanup() {};
    // Pod.getLogs() adds to the same array, so `logs` can have new lines without being a new array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logs, logs?.length, xtermRef]);

  function getJointLogs() {
    return logs?.join('').replaceAll('\n', '\r\n');
  }

  const content = (
    <DialogContent
      sx={theme => ({
        height: '80%',
        minHeight: '80%',
        display: 'flex',
        flexDirection: 'column',
        '& .xterm ': {
          height: '100vh', // So the terminal doesn't stay shrunk when shrinking vertically and maximizing again.
          '& .xterm-viewport': {
            width: 'initial !important', // BugFix: https://github.com/xtermjs/xterm.js/issues/3564#issuecomment-1004417440
          },
        },
        '& #xterm-container': {
          overflow: 'hidden',
          width: '100%',
          height: '100%',
          '& .terminal.xterm': {
            padding: theme.spacing(1),
          },
        },
      })}
    >
      <Grid container justifyContent="space-between" alignItems="center" wrap="nowrap">
        <Grid item container spacing={1}>
          {topActions.map((component, i) => (
            <Grid item key={i}>
              {component}
            </Grid>
          ))}
        </Grid>
        <Grid item xs>
          <ActionButton
            description={t('translation|Find')}
            onClick={() => setShowSearch(show => !show)}
            icon="mdi:magnify"
          />
        </Grid>
        <Grid item xs>
          <ActionButton
            description={t('translation|Clear')}
            onClick={() => clearPodLogs(xtermRef)}
            icon="mdi:broom"
          />
        </Grid>
        <Grid item xs>
          <ActionButton
            description={t('Download')}
            onClick={downloadLog}
            icon="mdi:file-download-outline"
          />
        </Grid>
        <Grid item xs>
          <ActionButton
            description={t('translation|Copy to clipboard')}
            onClick={copyLogs}
            icon="mdi:content-copy"
          />
        </Grid>
      </Grid>
      <Box
        sx={theme => ({
          paddingTop: theme.spacing(1),
          flex: 1,
          width: '100%',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column-reverse',
          position: 'relative',
        })}
      >
        {showReconnectButton && (
          <Button onClick={handleReconnect} color="info" variant="contained">
            {t('translation|Reconnect')}
          </Button>
        )}
        <div
          id="xterm-container"
          ref={setTerminalContainerRef}
          style={{ flex: 1, display: 'flex', flexDirection: 'column-reverse' }}
        />
        <SearchPopover
          open={showSearch && isTerminalReady}
          onClose={() => setShowSearch(false)}
          searchAddonRef={searchAddonRef}
        />
      </Box>
    </DialogContent>
  );

  if (props.noDialog) {
    return content;
  }

  return (
    <Dialog
      title={title}
      onFullScreenToggled={() => {
        setTimeout(() => {
          fitAddonRef.current?.fit();
        }, 1);
      }}
      withFullScreen
      onClose={onClose}
      {...other}
    >
      {content}
    </Dialog>
  );
}

// clears logs for pod
function clearPodLogs(xtermRef: React.MutableRefObject<XTerminal | null>) {
  xtermRef.current?.clear();
  // keeping this comment if logs dont print after clear
  // xtermRef.current?.write(getJointLogs());
}

function enableCopyPasteInXterm(xterm: XTerminal) {
  xterm.attachCustomKeyEventHandler(arg => {
    if (arg.ctrlKey && arg.code === 'KeyC' && arg.type === 'keydown') {
      const selection = xterm.getSelection();
      if (selection) {
        return false;
      }
    }
    if (arg.ctrlKey && arg.code === 'KeyV' && arg.type === 'keydown') {
      return false;
    }
    return true;
  });
}

interface SearchPopoverProps {
  searchAddonRef: { current: SearchAddon | null };
  open: boolean;
  onClose: () => void;
}

export function SearchPopover(props: SearchPopoverProps) {
  const { searchAddonRef, open, onClose } = props;
  const muiTheme = useTheme();
  const isDark = muiTheme.palette.mode === 'dark';
  const [searchResult, setSearchResult] = React.useState<
    { resultIndex: number; resultCount: number } | undefined
  >(undefined);
  const [searchText, setSearchText] = React.useState<string>('');
  const [caseSensitiveChecked, setCaseSensitiveChecked] = React.useState<boolean>(false);
  const [wholeWordMatchChecked, setWholeWordMatchChecked] = React.useState<boolean>(false);
  const [regexChecked, setRegexChecked] = React.useState<boolean>(false);
  const { t } = useTranslation(['translation']);
  const focusedRef = React.useCallback(
    (node: HTMLInputElement) => {
      if (open && !!node) {
        node.focus();
        node.select();
      }
    },
    [open]
  );

  const randomId = _.uniqueId('search-input-');

  const searchAddonTextDecorationOptions: ISearchOptions['decorations'] = {
    matchBackground: alpha(muiTheme.palette.warning.main, 0.5),
    activeMatchBackground: alpha(muiTheme.palette.primary.main, 0.6),
    matchOverviewRuler: muiTheme.palette.warning.main,
    activeMatchColorOverviewRuler: muiTheme.palette.primary.main,
  };

  useEffect(() => {
    if (!open) {
      searchAddonRef.current?.clearDecorations();
      searchAddonRef.current?.clearActiveDecoration();
      return;
    }

    // findNext emits results synchronously, so subscribe before starting the search.
    const disposable = searchAddonRef.current?.onDidChangeResults(args => {
      setSearchResult(args);
    });

    try {
      searchAddonRef.current?.findNext(searchText, {
        regex: regexChecked,
        caseSensitive: caseSensitiveChecked,
        wholeWord: wholeWordMatchChecked,
        decorations: searchAddonTextDecorationOptions,
      });
    } catch (e) {
      // Catch invalid regular expression error
      console.error('Error searching logs: ', e);
      searchAddonRef.current?.findNext('');
    }

    return function cleanup() {
      disposable?.dispose();
      // eslint-disable-next-line react-hooks/exhaustive-deps
      searchAddonRef.current?.findNext('');
    };
    // searchAddonTextDecorationOptions is rebuilt every render, but we still
    // want the existing match highlights / overview-ruler markers to update
    // when the user toggles themes mid-search, so we depend on the resolved
    // decoration colors rather than the object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    searchText,
    caseSensitiveChecked,
    wholeWordMatchChecked,
    regexChecked,
    open,
    searchAddonTextDecorationOptions.matchBackground,
    searchAddonTextDecorationOptions.activeMatchBackground,
    searchAddonTextDecorationOptions.matchOverviewRuler,
    searchAddonTextDecorationOptions.activeMatchColorOverviewRuler,
  ]);

  const handleFindNext = () => {
    searchAddonRef.current?.findNext(searchText, {
      regex: regexChecked,
      caseSensitive: caseSensitiveChecked,
      wholeWord: wholeWordMatchChecked,
      decorations: searchAddonTextDecorationOptions,
    });
  };

  const handleFindPrevious = () => {
    searchAddonRef.current?.findPrevious(searchText, {
      regex: regexChecked,
      caseSensitive: caseSensitiveChecked,
      wholeWord: wholeWordMatchChecked,
      decorations: searchAddonTextDecorationOptions,
    });
  };

  const handleClose = () => {
    onClose();
  };

  const onSearchTextChange = (event: any) => {
    setSearchText(event.target.value);
  };

  const handleInputKeyDown = (event: any) => {
    if (event.key === 'Enter') {
      if (event.shiftKey) {
        handleFindPrevious();
      } else {
        handleFindNext();
      }
    }
  };

  const searchTextColor = muiTheme.palette.text.primary;
  const grayText = {
    color: searchTextColor,
  };
  const redText = {
    color: muiTheme.palette.error.main,
  };

  const searchResults = () => {
    let color = grayText;
    let msg = '';
    if (!searchText) {
      msg = t('translation|No results');
    } else if (!searchResult) {
      msg = t('translation|Too many matches');
      color = redText;
    } else {
      if (searchResult.resultCount === 0) {
        msg = t('translation|No results');
        color = redText;
      } else {
        msg = t('translation|{{ currentIndex }} of {{ totalResults }}', {
          currentIndex:
            searchResult?.resultIndex !== undefined ? searchResult?.resultIndex + 1 : '?',
          totalResults:
            searchResult?.resultCount === undefined ? '999+' : searchResult?.resultCount,
        });
      }
    }

    return (
      <Box component="span" sx={color}>
        {msg}
      </Box>
    );
  };

  return !open ? (
    <></>
  ) : (
    <Paper
      sx={theme => {
        const popoverBg = theme.palette.background.paper;
        const inputBg = theme.palette.action.hover;
        const borderColor = theme.palette.divider;
        const focusBorder = theme.palette.primary.main;
        const checkedBg = alpha(theme.palette.primary.main, isDark ? 0.4 : 0.2);
        const disabledColor = theme.palette.action.disabled;
        return {
          position: 'absolute',
          background: popoverBg,
          top: 8,
          right: 15,
          padding: '4px 8px',
          zIndex: theme.zIndex.modal,
          marginRight: '7px',
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          borderLeft: `2px solid ${borderColor}`,
          '& .SearchTextArea': {
            background: inputBg,
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            padding: '1px 4px 2px 0',
            width: 240,
            '& .MuiInputBase-root': {
              color: searchTextColor,
              fontSize: '0.85rem',
              border: '1px solid rgba(0,0,0,0)',
              '&.Mui-focused': {
                border: `1px solid ${focusBorder}`,
              },
              '&>input': {
                padding: '2px 4px',
              },
            },
            '& .MuiIconButton-root': {
              margin: '0 1px',
              padding: theme.spacing(0.5),
              fontSize: '1.05rem',
              color: searchTextColor,
              borderRadius: 4,
              '&.checked': {
                background: checkedBg,
              },
            },
          },
          '& .search-results': {
            width: 70,
            marginLeft: 8,
            fontSize: '0.8rem',
          },
          '& .search-actions': {
            '& .MuiIconButton-root': {
              padding: 2,
              fontSize: '1.05rem',
              color: searchTextColor,
              '&.Mui-disabled': {
                color: disabledColor,
              },
            },
          },
        };
      }}
    >
      <Box className="SearchTextArea">
        <InputBase
          value={searchText}
          onChange={onSearchTextChange}
          placeholder={t('translation|Find')}
          inputProps={{ autoComplete: 'off', type: 'text', name: randomId, id: randomId }}
          onKeyDown={handleInputKeyDown}
          inputRef={focusedRef}
        />
        <ActionButton
          icon="mdi:format-letter-case"
          onClick={() => setCaseSensitiveChecked(!caseSensitiveChecked)}
          description={t('translation|Match case')}
          iconButtonProps={{
            className: caseSensitiveChecked ? 'checked' : '',
          }}
        />
        <ActionButton
          icon="mdi:format-letter-matches"
          onClick={() => setWholeWordMatchChecked(!wholeWordMatchChecked)}
          description={t('translation|Match whole word')}
          iconButtonProps={{
            className: wholeWordMatchChecked ? 'checked' : '',
          }}
        />
        <ActionButton
          icon="mdi:regex"
          onClick={() => setRegexChecked(!regexChecked)}
          description={t('translation|Use regular expression')}
          iconButtonProps={{
            className: regexChecked ? 'checked' : '',
          }}
        />
      </Box>
      <div className="search-results">{searchResults()}</div>
      <div className="search-actions">
        <ActionButton
          icon="mdi:arrow-up"
          onClick={handleFindPrevious}
          description={t('translation|Previous Match (Shift+Enter)')}
          iconButtonProps={{
            disabled: !searchResult?.resultCount && searchResult?.resultCount !== undefined,
          }}
        />
        <ActionButton
          icon="mdi:arrow-down"
          onClick={handleFindNext}
          description={t('translation|Next Match (Enter)')}
          iconButtonProps={{
            disabled: !searchResult?.resultCount && searchResult?.resultCount !== undefined,
          }}
        />
        <ActionButton icon="mdi:close" onClick={handleClose} description={t('translation|Close')} />
      </div>
    </Paper>
  );
}
