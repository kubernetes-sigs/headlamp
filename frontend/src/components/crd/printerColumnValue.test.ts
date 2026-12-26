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
import { localeDate } from '../../lib/util';
import { getPrinterColumnTime, getPrinterColumnValue } from './printerColumnValue';

describe('getPrinterColumnValue', () => {
  const dateCol = { name: 'Finished', type: 'date', jsonPath: '.status.completionTime' };

  it('returns an empty string for a date column whose field is missing', () => {
    const item = { jsonData: { metadata: { name: 'still-running' } } };

    expect(getPrinterColumnValue(item, dateCol)).toBe('');
  });

  it('formats a date column whose field is set', () => {
    const completionTime = '2026-10-10T09:30:00Z';
    const item = { jsonData: { status: { completionTime } } };

    const value = getPrinterColumnValue(item, dateCol);

    expect(value).toBe(localeDate(new Date(completionTime)));
    expect(value).not.toBe('Invalid Date');
  });

  it('returns non-date columns as strings', () => {
    const item = { jsonData: { status: { phase: 'Running' } } };

    expect(getPrinterColumnValue(item, { type: 'string', jsonPath: '.status.phase' })).toBe(
      'Running'
    );
    expect(getPrinterColumnValue(item, { type: 'integer', jsonPath: '.status.missing' })).toBe('');
  });

  it('shows object values as JSON instead of "[object Object]"', () => {
    const item = {
      jsonData: { spec: { selector: { app: 'web' }, ports: [{ port: 80 }, { port: 443 }] } },
    };

    expect(getPrinterColumnValue(item, { type: 'string', jsonPath: '.spec.selector' })).toBe(
      '{"app":"web"}'
    );
    expect(getPrinterColumnValue(item, { type: 'string', jsonPath: '.spec.ports' })).toBe(
      '{"port":80},{"port":443}'
    );
  });

  it('keeps lists of plain values comma-separated', () => {
    const item = { jsonData: { spec: { hosts: ['a.example.com', 'b.example.com'] } } };

    expect(getPrinterColumnValue(item, { type: 'string', jsonPath: '.spec.hosts' })).toBe(
      'a.example.com,b.example.com'
    );
  });
});

describe('getPrinterColumnTime', () => {
  const dateCol = { jsonPath: '.status.completionTime' };

  it('returns the time in milliseconds, and 0 when the field is missing', () => {
    const item = { jsonData: { status: { completionTime: '2026-01-02T09:00:00Z' } } };

    expect(getPrinterColumnTime(item, dateCol)).toBe(Date.UTC(2026, 0, 2, 9));
    expect(getPrinterColumnTime({ jsonData: {} }, dateCol)).toBe(0);
  });
});
