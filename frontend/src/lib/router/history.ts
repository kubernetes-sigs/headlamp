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

import type { Location, LocationDescriptor, LocationKey } from 'history';
import { createLocation as nativeCreateLocation } from 'history/esm/history.js';

export * from 'history/esm/history.js';

function preserveClusterEscapes(pathname: string): string {
  const segments = pathname.split('/');
  return segments
    .map((segment, index) =>
      index > 0 && segments[index - 1] === 'c'
        ? segment.replace(/%([0-9a-f]{2})/gi, '%25$1')
        : segment
    )
    .join('/');
}

// React Router v5 calls history's public createLocation before asking for an
// href. Preserve cluster escapes at that routing boundary, not in global decodeURI.
// history's own browser/hash/memory implementations retain their native decoder.
export function createLocation<S = unknown>(
  path: LocationDescriptor<S>,
  state?: S,
  key?: LocationKey,
  currentLocation?: Location<S>
): Location<S> {
  if (typeof path === 'string') {
    const suffixIndex = path.search(/[?#]/);
    const pathname = suffixIndex === -1 ? path : path.slice(0, suffixIndex);
    const suffix = suffixIndex === -1 ? '' : path.slice(suffixIndex);
    return nativeCreateLocation(
      preserveClusterEscapes(pathname) + suffix,
      state,
      key,
      currentLocation
    );
  }
  if (typeof path?.pathname === 'string') {
    return nativeCreateLocation(
      { ...path, pathname: preserveClusterEscapes(path.pathname) },
      state,
      key,
      currentLocation
    );
  }
  return nativeCreateLocation(path, state, key, currentLocation);
}
