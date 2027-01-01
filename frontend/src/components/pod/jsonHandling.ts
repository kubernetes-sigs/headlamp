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

const UNESCAPE_MAP: Record<string, string> = {
  '\\r\\n': '\r\n',
  '\\n': '\n',
  '\\t': '\t',
  '\\"': '"',
  "\\'": "'",
  '\\\\': '\\',
};

/**
 * Unescapes common JSON string escape sequences in a single pass so an escaped
 * backslash followed by n/t/etc. (e.g. `\\n`) becomes `\n` rather than `\<newline>`.
 */
export function unescapeStringLiterals(str: string): string {
  return str.replace(/\\(?:r\\n|n|t|"|'|\\)/g, match => UNESCAPE_MAP[match] ?? match);
}

const JSON_STRING = '"(?:\\\\.|[^"\\\\])*"';
const JSON_NUMBER = '-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?(?![\\w.])';
const JSON_TOKEN_REGEX = new RegExp(
  `(${JSON_STRING})(?=:)|(: )(${JSON_STRING}|${JSON_NUMBER}|(?:true|false|null)\\b)|${JSON_STRING}`,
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

/**
 * Splits a log entry into an optional leading prefix (e.g. a timestamp line)
 * and a valid JSON object body if the entry contains a prettified JSON object.
 * Returns null for plain-text entries so they are never modified.
 */
function splitPrettifiedJsonEntry(
  entry: string
): { prefix: string; json: string; suffix: string } | null {
  const firstBrace = entry.indexOf('{');
  if (firstBrace === -1) {
    return null;
  }
  if (firstBrace > 0 && entry[firstBrace - 1] !== '\n') {
    return null;
  }
  const lastBrace = entry.lastIndexOf('}');
  if (lastBrace <= firstBrace) {
    return null;
  }
  const json = entry.slice(firstBrace, lastBrace + 1);
  try {
    const parsed = JSON.parse(json);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
  } catch {
    return null;
  }
  return {
    prefix: entry.slice(0, firstBrace),
    json,
    suffix: entry.slice(lastBrace + 1),
  };
}

/**
 * Formats only the JSON object portion of a prettified log entry, preserving
 * plain-text entries and leading prefixes (such as timestamps) untouched.
 */
export function formatPrettifiedJsonEntry(
  entry: string,
  options: { colorize?: boolean; unescape?: boolean }
): string {
  const parts = splitPrettifiedJsonEntry(entry);
  if (!parts) {
    return entry;
  }
  let formattedJson = parts.json;
  if (options.colorize) {
    formattedJson = colorizePrettifiedLog(formattedJson);
  }
  if (options.unescape) {
    formattedJson = unescapeStringLiterals(formattedJson);
  }
  return `${parts.prefix}${formattedJson}${parts.suffix}`;
}
