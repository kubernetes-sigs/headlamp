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
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DatePicker, DateTimePicker, TimePicker } from './lazyDatePickers';

vi.mock('@mui/x-date-pickers/DatePicker/DatePicker', () => ({
  DatePicker: React.forwardRef((props: { label?: string }, ref: React.Ref<HTMLDivElement>) => (
    <div ref={ref} data-testid="date-picker">
      {props.label}
    </div>
  )),
}));

vi.mock('@mui/x-date-pickers/DateTimePicker/DateTimePicker', () => ({
  DateTimePicker: React.forwardRef((props: { label?: string }, ref: React.Ref<HTMLDivElement>) => (
    <div ref={ref} data-testid="datetime-picker">
      {props.label}
    </div>
  )),
}));

vi.mock('@mui/x-date-pickers/TimePicker/TimePicker', () => ({
  TimePicker: React.forwardRef((props: { label?: string }, ref: React.Ref<HTMLDivElement>) => (
    <div ref={ref} data-testid="time-picker">
      {props.label}
    </div>
  )),
}));

describe('lazyDatePickers', () => {
  it('lazily loads DatePicker and forwards props and ref', async () => {
    const ref = React.createRef<HTMLDivElement>();
    render(<DatePicker ref={ref} label="Start Date" />);

    const el = await screen.findByTestId('date-picker');
    expect(el).toHaveTextContent('Start Date');
    expect(ref.current).toBe(el);
  });

  it('lazily loads DateTimePicker and forwards props and ref', async () => {
    const ref = React.createRef<HTMLDivElement>();
    render(<DateTimePicker ref={ref} label="Start DateTime" />);

    const el = await screen.findByTestId('datetime-picker');
    expect(el).toHaveTextContent('Start DateTime');
    expect(ref.current).toBe(el);
  });

  it('lazily loads TimePicker and forwards props and ref', async () => {
    const ref = React.createRef<HTMLDivElement>();
    render(<TimePicker ref={ref} label="Start Time" />);

    const el = await screen.findByTestId('time-picker');
    expect(el).toHaveTextContent('Start Time');
    expect(ref.current).toBe(el);
  });
});
