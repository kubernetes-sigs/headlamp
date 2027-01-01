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
import { createMemoryHistory } from 'history';
import React from 'react';
import { Router } from 'react-router-dom';
import { useGraphViewState } from './useGraphViewState';

describe('useGraphViewState', () => {
  function setup(initialPath: string) {
    const history = createMemoryHistory({ initialEntries: [initialPath] });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Router history={history}>{children}</Router>
    );
    return { history, wrapper };
  }

  it('keeps the state in the URL when not embedded', () => {
    const { history, wrapper } = setup('/map');
    const { result } = renderHook(() => useGraphViewState<string | undefined>('node', 'a', false), {
      wrapper,
    });

    expect(result.current[0]).toBe('a');
    expect(history.location.search).toBe('?node=a');

    act(() => result.current[1]('b'));

    expect(result.current[0]).toBe('b');
    expect(history.location.search).toBe('?node=b');
  });

  it('keeps the state in the component and leaves the URL alone when embedded', () => {
    const { history, wrapper } = setup('/c/test/crd?tab=graph');
    const initialLength = history.length;
    const { result } = renderHook(() => useGraphViewState<string | undefined>('node', 'a', true), {
      wrapper,
    });

    expect(result.current[0]).toBe('a');
    expect(history.location.search).toBe('?tab=graph');

    act(() => result.current[1]('b'));
    expect(result.current[0]).toBe('b');
    act(() => result.current[1](undefined));
    expect(result.current[0]).toBeUndefined();

    expect(history.location.search).toBe('?tab=graph');
    expect(history.length).toBe(initialLength);
  });

  it('returns the same setter across renders when embedded', () => {
    const { wrapper } = setup('/map');
    const { result, rerender } = renderHook(
      () => useGraphViewState<string | undefined>('node', 'a', true),
      { wrapper }
    );
    const firstSetter = result.current[1];

    rerender();
    expect(result.current[1]).toBe(firstSetter);

    act(() => result.current[1]('b'));
    expect(result.current[0]).toBe('b');
    expect(result.current[1]).toBe(firstSetter);
  });

  it('ignores node and group query parameters of the host page when embedded', () => {
    const { wrapper } = setup('/map?node=from-url&group=node');
    const { result } = renderHook(() => useGraphViewState<string | undefined>('node', 'a', true), {
      wrapper,
    });

    expect(result.current[0]).toBe('a');
  });

  it('gives two embedded graphs on one page independent state', () => {
    const { history, wrapper } = setup('/page');
    const { result } = renderHook(
      () => ({
        first: useGraphViewState('node', undefined as string | undefined, true),
        second: useGraphViewState('node', undefined as string | undefined, true),
      }),
      { wrapper }
    );

    act(() => result.current.first[1]('one'));
    act(() => result.current.second[1]('two'));

    expect(result.current.first[0]).toBe('one');
    expect(result.current.second[0]).toBe('two');
    expect(history.location.search).toBe('');
  });
});
