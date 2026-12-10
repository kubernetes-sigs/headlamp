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

/** An empty items array alone does not distinguish an initial failure from a loaded snapshot. */
export function hasListSnapshot(result: {
  items?: readonly unknown[] | null;
  clusterResults?: Record<string, unknown>;
}): boolean {
  return !!result.items?.length || Object.keys(result.clusterResults ?? {}).length > 0;
}

/** Every in-flight list request has produced a snapshot, including loaded empty lists. */
export function hasCompleteListSnapshot(result: {
  data?: readonly unknown[] | null;
  items?: readonly unknown[] | null;
  clusterResults?: Record<string, unknown>;
  hasCompleteSnapshot?: boolean;
}): boolean {
  if (result.hasCompleteSnapshot !== undefined) {
    return (
      result.hasCompleteSnapshot &&
      (hasListSnapshot(result) ||
        (Array.isArray(result.data) &&
          result.data.some(snapshot => snapshot !== null && snapshot !== undefined)))
    );
  }
  if (!hasListSnapshot(result)) return false;
  return (
    !Array.isArray(result.data) ||
    result.data.every(snapshot => snapshot !== null && snapshot !== undefined)
  );
}
