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

import {
  ANSI_BLUE,
  ANSI_GREEN,
  ANSI_RESET,
  colorizePrettifiedLog,
  formatPrettifiedJsonEntry,
  unescapeStringLiterals,
} from './jsonHandling';

describe('colorizePrettifiedLog', () => {
  it('colors JSON keys and string values', () => {
    const input = `{\n  "username": "Bob"\n}`;
    const expected = `{\n  ${ANSI_BLUE}"username"${ANSI_RESET}: ${ANSI_GREEN}"Bob"${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('colors numeric values', () => {
    const input = `{\n  "count": 42\n}`;
    const expected = `{\n  ${ANSI_BLUE}"count"${ANSI_RESET}: ${ANSI_GREEN}42${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('colors boolean and null values', () => {
    const input = `{\n  "enabled": false,\n  "config": null\n}`;
    const expected = `{\n  ${ANSI_BLUE}"enabled"${ANSI_RESET}: ${ANSI_GREEN}false${ANSI_RESET},\n  ${ANSI_BLUE}"config"${ANSI_RESET}: ${ANSI_GREEN}null${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('handles floats correctly', () => {
    const input = `{\n  "temperature": 72.5\n}`;
    const expected = `{\n  ${ANSI_BLUE}"temperature"${ANSI_RESET}: ${ANSI_GREEN}72.5${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('returns original string on error', () => {
    const input = `invalid log entry`;
    expect(colorizePrettifiedLog(input)).toBe(input);
  });
  it('does not inject nested ANSI codes into string values containing colons', () => {
    const input = `{\n  "msg": "status: 200 ok",\n  "detail": "ok: true, prev: null"\n}`;
    const expected = `{\n  ${ANSI_BLUE}"msg"${ANSI_RESET}: ${ANSI_GREEN}"status: 200 ok"${ANSI_RESET},\n  ${ANSI_BLUE}"detail"${ANSI_RESET}: ${ANSI_GREEN}"ok: true, prev: null"${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('handles escaped quotes inside string values', () => {
    const input = `{\n  "msg": "say \\"hello\\"",\n  "err": "parse \\"foo\\": bar"\n}`;
    const expected = `{\n  ${ANSI_BLUE}"msg"${ANSI_RESET}: ${ANSI_GREEN}"say \\"hello\\""${ANSI_RESET},\n  ${ANSI_BLUE}"err"${ANSI_RESET}: ${ANSI_GREEN}"parse \\"foo\\": bar"${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('colors empty string values', () => {
    const input = `{\n  "msg": ""\n}`;
    const expected = `{\n  ${ANSI_BLUE}"msg"${ANSI_RESET}: ${ANSI_GREEN}""${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('colors negative and scientific-notation numbers without altering timestamps', () => {
    const input = `2026-01-01T12:00:00Z\n{\n  "delta": -12.5,\n  "rate": 1.5e-3\n}`;
    const expected = `2026-01-01T12:00:00Z\n{\n  ${ANSI_BLUE}"delta"${ANSI_RESET}: ${ANSI_GREEN}-12.5${ANSI_RESET},\n  ${ANSI_BLUE}"rate"${ANSI_RESET}: ${ANSI_GREEN}1.5e-3${ANSI_RESET}\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('does not inject ANSI codes into string elements inside arrays', () => {
    const input = `{\n  "messages": [\n    "status: 200 ok",\n    "ok: true"\n  ]\n}`;
    const expected = `{\n  ${ANSI_BLUE}"messages"${ANSI_RESET}: [\n    "status: 200 ok",\n    "ok: true"\n  ]\n}`;
    expect(colorizePrettifiedLog(input)).toBe(expected);
  });

  it('preserves key/value colors when unescaping after colorization for strings ending in a backslash', () => {
    const prettyJson = JSON.stringify({ path: 'C:\\Users\\', next: 'ok' }, null, 2);
    const result = unescapeStringLiterals(colorizePrettifiedLog(prettyJson));
    const expected = `{\n  ${ANSI_BLUE}"path"${ANSI_RESET}: ${ANSI_GREEN}"C:\\Users\\"${ANSI_RESET},\n  ${ANSI_BLUE}"next"${ANSI_RESET}: ${ANSI_GREEN}"ok"${ANSI_RESET}\n}`;
    expect(result).toBe(expected);
  });
});

describe('formatPrettifiedJsonEntry', () => {
  it('leaves plain-text lines containing escape sequences untouched', () => {
    const plain = '2026-01-01T00:00:00Z C:\\temp\\new\n';
    expect(formatPrettifiedJsonEntry(plain, { colorize: true, unescape: true })).toBe(plain);
    expect(formatPrettifiedJsonEntry(plain, { unescape: true })).toBe(plain);
  });

  it('preserves prefixes while colorizing and unescaping only the JSON body', () => {
    const prefix = '2026-01-01T00:00:00Z C:\\temp\\new\n';
    const prettyJson = JSON.stringify({ path: 'C:\\Users\\', next: 'ok' }, null, 2);
    const entry = `${prefix}${prettyJson}\n`;

    expect(formatPrettifiedJsonEntry(entry, { colorize: true, unescape: true })).toBe(
      `${prefix}{\n  ${ANSI_BLUE}"path"${ANSI_RESET}: ${ANSI_GREEN}"C:\\Users\\"${ANSI_RESET},\n  ${ANSI_BLUE}"next"${ANSI_RESET}: ${ANSI_GREEN}"ok"${ANSI_RESET}\n}\n`
    );
    expect(formatPrettifiedJsonEntry(entry, { unescape: true })).toBe(
      `${prefix}{\n  "path": "C:\\Users\\",\n  "next": "ok"\n}\n`
    );
  });
});
