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

export const ANSI_BLUE = '\x1b[34m';
export const ANSI_GREEN = '\x1b[32m';
export const ANSI_RESET = '\x1b[0m';

const JSON_STRING = '"(?:\\\\.|[^"\\\\])*"';
const JSON_NUMBER = '-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?(?![\\w.])';
const JSON_TOKEN_REGEX = new RegExp(
  `(${JSON_STRING})(?=:)|(: )(${JSON_STRING}|${JSON_NUMBER}|(?:true|false|null)\\b)`,
  'g'
);

/**
 * Colorizes a JSON log entry with ANSI color codes for better readability.
 * @param logEntry - The log entry to colorize
 * @returns The colorized log entry string
 */
export function colorizePrettifiedLog(logEntry: string): string {
  try {
    return logEntry.replace(
      JSON_TOKEN_REGEX,
      (match, key: string | undefined, colon: string | undefined, value: string | undefined) => {
        if (key !== undefined) {
          return `${ANSI_BLUE}${key}${ANSI_RESET}`;
        }
        if (colon !== undefined && value !== undefined) {
          return `${colon}${ANSI_GREEN}${value}${ANSI_RESET}`;
        }
        return match;
      }
    );
  } catch {
    return logEntry;
  }
}
