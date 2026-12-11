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

import '../../i18n/config';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { isValidSchedule } from './cronJobValidation';

// See CreateResourceForm.test.tsx: avoid the lib/k8s barrel cycle.
vi.mock('../../lib/k8s/namespace', () => ({
  default: { useList: () => [[], null] },
}));

const { default: CreateCronJobForm } = await import('./CreateCronJobForm');

/** A CronJob with every required field filled in. */
const filledCronJob = {
  apiVersion: 'batch/v1',
  kind: 'CronJob',
  metadata: { name: 'nightly-report', namespace: 'default' },
  spec: {
    schedule: '*/5 * * * *',
    jobTemplate: {
      spec: {
        template: {
          spec: {
            containers: [{ name: 'report', image: 'busybox:1.37' }],
            restartPolicy: 'OnFailure',
          },
        },
      },
    },
  },
};

/** Renders the form with its resource kept in state, like the create dialog does. */
function renderForm(initial: Record<string, any>) {
  const latest: { valid?: boolean } = {};
  function Harness() {
    const [resource, setResource] = React.useState(initial);
    return (
      <CreateCronJobForm
        resource={resource}
        onChange={setResource}
        onValidChange={valid => {
          latest.valid = valid;
        }}
      />
    );
  }
  render(<Harness />);
  return latest;
}

const scheduleInput = () => screen.getByRole('textbox', { name: /^Schedule/ });

describe('CreateCronJobForm schedule', () => {
  it('is required, so the form is not valid without a schedule', () => {
    const latest = renderForm(filledCronJob);
    expect(latest.valid).toBe(true);

    fireEvent.change(scheduleInput(), { target: { value: '' } });
    expect(latest.valid).toBe(false);

    fireEvent.change(scheduleInput(), { target: { value: '0 2 * * *' } });
    expect(latest.valid).toBe(true);
    expect(scheduleInput()).toBeRequired();
  });

  it('shows an error and is not valid until Kubernetes would accept the schedule', () => {
    const latest = renderForm(filledCronJob);
    const error = /^Enter a valid cron expression/;
    expect(screen.queryByText(error)).toBeNull();

    // Six fields, the first one for seconds, like some other schedulers use.
    fireEvent.change(scheduleInput(), { target: { value: '0 0 12 * * ?' } });
    expect(latest.valid).toBe(false);
    expect(scheduleInput()).toBeInvalid();
    expect(screen.getByText(error)).toBeVisible();

    fireEvent.change(scheduleInput(), { target: { value: '0 12 * * ?' } });
    expect(latest.valid).toBe(true);
    expect(scheduleInput()).toBeValid();
    expect(screen.queryByText(error)).toBeNull();
  });
});

describe('isValidSchedule', () => {
  it.each([
    '*/5 * * * *',
    '05 08 1,15 * *',
    '5/15 9-17/2 * * *',
    '0 0 ? jan-mar MON-FRI',
    ' 0  2 * * 0 ',
    '@daily',
    '@every 1h30m',
    '@every 2562047h47m16.854775807s',
    '@every -9223372036854775808ns',
    '@every +0',
    '@every .5µs.5μs',
    '+5/+15 * * * *',
    '*/9223372036854775807 * * * *',
  ])('accepts %s', schedule => {
    expect(isValidSchedule(schedule)).toBe(true);
  });

  it.each([
    'not a cron expression',
    '* * * *',
    '0 0 12 * * ?',
    '60 * * * *',
    '0 24 * * *',
    '0 0 0 * *',
    '0 0 * 13 *',
    '0 0 * * 7',
    '30-10 * * * *',
    '*/0 * * * *',
    '1e1 * * * *',
    '0 0 L * *',
    '@everyday',
    '@every 5',
    '@every 3000000h',
    '@every 2562047h47m16.854775808s',
    '@every -9223372036854775809ns',
    '@every 9223372036854775807ns1ns',
    '@every 1h-30m',
    '@every +',
    '*/9223372036854775808 * * * *',
    'TZ=UTC 0 2 * * *',
    5,
    undefined,
  ])('rejects %s', schedule => {
    expect(isValidSchedule(schedule)).toBe(false);
  });
});
