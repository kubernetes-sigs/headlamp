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

// Shared by resource forms. Kept out of index.tsx so they don't become plugin API.

/** Parse the raw text of a whole-number input. Returns `undefined` for an
 *  empty input (clear the value), `null` when the text isn't a whole number
 *  of at least `min` (ignore the edit), and the parsed number otherwise. */
export function parseWholeNumberInput(raw: string, min?: number): number | undefined | null {
  if (raw === '') {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || (min !== undefined && parsed < min)) {
    return null;
  }
  return parsed;
}

/** Whether a pod spec's `containers` list is complete enough to apply: at
 *  least one container, each with a name, an image and in-range ports. */
export function areContainersValid(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (c: any) =>
        c?.name &&
        typeof c.name === 'string' &&
        c.name.trim().length > 0 &&
        c?.image &&
        typeof c.image === 'string' &&
        c.image.trim().length > 0 &&
        (c.ports === undefined ||
          c.ports === null ||
          (Array.isArray(c.ports) &&
            c.ports.every(
              (p: any) =>
                p &&
                typeof p === 'object' &&
                Number.isInteger(p.containerPort) &&
                p.containerPort >= 1 &&
                p.containerPort <= 65535
            )))
    )
  );
}
