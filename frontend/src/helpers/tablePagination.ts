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

export const DEFAULT_TABLE_PAGE_SIZE = 5;

/**
 * Checks whether a URL pagination value (page size or 1-indexed page) is a positive safe integer.
 *
 * @param value - Candidate pagination value.
 * @returns True when `value` is a finite positive safe integer.
 */
export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Returns `value` when it is a valid page size, otherwise falls back to `fallback`
 * (or `DEFAULT_TABLE_PAGE_SIZE` if `fallback` is also invalid).
 *
 * @param value - Candidate page size value.
 * @param fallback - Configured default page size to fall back to.
 * @returns A positive safe integer page size.
 */
export function sanitizePageSize(value: unknown, fallback: number): number {
  if (isPositiveSafeInteger(value)) {
    return value;
  }
  return isPositiveSafeInteger(fallback) ? fallback : DEFAULT_TABLE_PAGE_SIZE;
}
