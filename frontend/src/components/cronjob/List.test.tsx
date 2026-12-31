/*
 * Copyright 2026 The Kubernetes Authors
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

import { render, screen } from '@testing-library/react';
import cronstrue from 'cronstrue/i18n';
import { describe, expect, it, vi } from 'vitest';
import { supportedLanguages } from '../../i18n/config';
import { TestContext } from '../../test';
import CronJobList, { getCronstrueLocale, getSchedule } from './List';

const mockListView = vi.hoisted(() => vi.fn());

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

describe('getCronstrueLocale', () => {
  it.each([
    ['en', 'en'],
    ['tr', 'tr'],
    ['pt-BR', 'pt_BR'],
    ['pt-PT', 'pt_PT'],
    ['pt', 'pt_PT'],
    ['zh-TW', 'zh_TW'],
    ['zh', 'zh_CN'],
    ['en-US', 'en'],
    ['hi', 'en'],
  ])('maps %s to %s', (language, expected) => {
    expect(getCronstrueLocale(language)).toBe(expected);
  });

  it('gives cronstrue a known locale for every supported language', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const language of Object.keys(supportedLanguages)) {
      cronstrue.toString('0 9 * * 1', { locale: getCronstrueLocale(language) });
    }
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('getSchedule', () => {
  it('keeps the cron fields in left-to-right order in right-to-left languages', () => {
    const cronJob = { spec: { schedule: '0 2 * * *' } } as any;
    render(<div dir="rtl">{getSchedule(cronJob, 'ar')}</div>);

    expect(screen.getByText('0 2 * * *')).toHaveAttribute('dir', 'ltr');
  });
});

describe('CronJobList', () => {
  it('shows the time zone next to the schedule, and None when it is unset', () => {
    render(
      <TestContext>
        <CronJobList />
      </TestContext>
    );
    const { columns } = mockListView.mock.calls[0][0];
    const scheduleIndex = columns.findIndex((column: any) => column.id === 'schedule');
    const timeZone = columns[scheduleIndex + 1];

    expect(timeZone.id).toBe('timeZone');
    expect(timeZone.getValue({ spec: { timeZone: 'America/New_York' } })).toBe('America/New_York');
    expect(timeZone.getValue({ spec: {} })).toContain('None');
  });
});
