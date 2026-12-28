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

import { useCallback } from 'react';
import { useLocalStorageState } from '../../globalSearch/useLocalStorageState';

/** The numbers of log lines that can be chosen. -1 means all of them. */
const LOG_LINES_CHOICES = [100, 1000, 2500, -1];
const DEFAULT_LOG_LINES = 100;

/**
 * The number of log lines to show, kept in local storage so it stays the same across
 * navigation and reloads.
 *
 * @returns The number of lines, which is the default one when the stored value isn't one
 * of the choices, and a function that sets it from a number or a select's string value.
 */
export function useLogLines() {
  const [storedLines, setStoredLines] = useLocalStorageState<number>(
    'headlamp.logs.lines',
    DEFAULT_LOG_LINES
  );
  const lines = LOG_LINES_CHOICES.includes(storedLines) ? storedLines : DEFAULT_LOG_LINES;
  const setLines = useCallback(
    (value: number | string) => setStoredLines(Number(value)),
    [setStoredLines]
  );

  return [lines, setLines] as const;
}
