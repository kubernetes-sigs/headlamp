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

import { useState } from 'react';
import { useQueryParamsState } from './useQueryParamsState';

type UseGraphViewStateReturnType<T> = [
  T | undefined,
  (newValue: T | undefined, params?: { replace?: boolean }) => void
];

/**
 * Keeps a piece of GraphView state, such as the selected node or the grouping,
 * either in the page URL query parameters or in component state.
 *
 * The full page Map uses the URL so views can be shared and the browser back
 * button works. A GraphView embedded in another page must not touch the URL of
 * the host page, so there the state lives in the component instead.
 *
 * @param param - Name of the query parameter used when the state is kept in the URL.
 * @param initialState - Initial value of the state.
 * @param embedded - When true the state is kept in the component and the URL is left alone.
 * @returns The current value and a setter, like `useQueryParamsState`.
 */
export function useGraphViewState<T extends string | undefined>(
  param: string,
  initialState: T,
  embedded: boolean
): UseGraphViewStateReturnType<T> {
  // Both hooks are always called so the hook order does not depend on `embedded`.
  // `useQueryParamsState` only writes to the URL for a defined initial state or
  // when its setter is called, and neither happens in embedded mode.
  const [urlValue, setUrlValue] = useQueryParamsState<T>(
    param,
    (embedded ? undefined : initialState) as T
  );
  const [localValue, setLocalValue] = useState<T | undefined>(initialState);

  return embedded
    ? [localValue, (newValue: T | undefined) => setLocalValue(newValue)]
    : [urlValue, setUrlValue];
}
