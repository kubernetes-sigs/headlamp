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

  it('shows only the first match when the JSONPath has several, like kubectl', () => {
    const first = '2026-01-02T09:00:00Z';
    const item = {
      jsonData: {
        status: {
          conditions: [
            { type: 'Ready', lastTransitionTime: first },
            { type: 'Synced', lastTransitionTime: '2026-03-04T10:00:00Z' },
          ],
        },
      },
    };

    expect(
      getPrinterColumnValue(item, { type: 'string', jsonPath: '.status.conditions[*].type' })
    ).toBe('Ready');
    expect(
      getPrinterColumnValue(item, {
        type: 'date',
        jsonPath: '.status.conditions[*].lastTransitionTime',
      })
    ).toBe(localeDate(new Date(first)));
  });

  it('keeps every item when the single match is a list', () => {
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

  it('uses the first match when the JSONPath has several', () => {
    const item = {
      jsonData: {
        status: {
          conditions: [
            { lastTransitionTime: '2026-01-02T09:00:00Z' },
            { lastTransitionTime: '2026-03-04T10:00:00Z' },
          ],
        },
      },
    };

    expect(
      getPrinterColumnTime(item, { jsonPath: '.status.conditions[*].lastTransitionTime' })
    ).toBe(Date.UTC(2026, 0, 2, 9));
  });
});
