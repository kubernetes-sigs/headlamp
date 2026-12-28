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

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLogLines } from './useLogLines';

describe('useLogLines', () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('shows 100 lines when nothing is stored', () => {
    const { result } = renderHook(() => useLogLines());

    expect(result.current[0]).toBe(100);
  });

  it.each([1000, 2500, -1])('restores %s stored lines', stored => {
    localStorage.setItem('headlamp.logs.lines', JSON.stringify(stored));
    const { result } = renderHook(() => useLogLines());

    expect(result.current[0]).toBe(stored);
  });

  it.each(['"1000"', '42', 'null', '{"lines":1000}', 'not json'])(
    'falls back to 100 lines when %s is stored',
    stored => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      localStorage.setItem('headlamp.logs.lines', stored);
      const { result } = renderHook(() => useLogLines());

      expect(result.current[0]).toBe(100);
    }
  );

  it('stores the lines chosen in a select as a number', () => {
    const { result } = renderHook(() => useLogLines());

    // A select gives its value as a string.
    act(() => result.current[1]('1000'));

    expect(result.current[0]).toBe(1000);
    expect(localStorage.getItem('headlamp.logs.lines')).toBe('1000');
  });

  it('keeps the chosen lines for the next viewer, as after navigating back', () => {
    const first = renderHook(() => useLogLines());
    act(() => first.result.current[1](2500));
    first.unmount();

    const { result } = renderHook(() => useLogLines());

    expect(result.current[0]).toBe(2500);
  });
});
