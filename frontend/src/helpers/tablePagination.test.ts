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

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TABLE_PAGE_SIZE,
  isPositiveSafeInteger,
  sanitizePageSize,
} from './tablePagination';

describe('tablePagination', () => {
  it('accepts positive safe integers', () => {
    expect(isPositiveSafeInteger(1)).toBe(true);
    expect(isPositiveSafeInteger(15)).toBe(true);
    expect(isPositiveSafeInteger(100)).toBe(true);
  });

  it('rejects zero, negative, fractional, non-finite, and non-numeric values', () => {
    expect(isPositiveSafeInteger(0)).toBe(false);
    expect(isPositiveSafeInteger(-1)).toBe(false);
    expect(isPositiveSafeInteger(0.5)).toBe(false);
    expect(isPositiveSafeInteger(2.5)).toBe(false);
    expect(isPositiveSafeInteger(NaN)).toBe(false);
    expect(isPositiveSafeInteger(Infinity)).toBe(false);
    expect(isPositiveSafeInteger(-Infinity)).toBe(false);
    expect(isPositiveSafeInteger('10')).toBe(false);
    expect(isPositiveSafeInteger(null)).toBe(false);
    expect(isPositiveSafeInteger(undefined)).toBe(false);
  });

  it('falls back to configured default or DEFAULT_TABLE_PAGE_SIZE when invalid', () => {
    expect(sanitizePageSize(25, 15)).toBe(25);
    expect(sanitizePageSize(0, 15)).toBe(15);
    expect(sanitizePageSize(2.5, 10)).toBe(10);
    expect(sanitizePageSize(Infinity, 20)).toBe(20);
    expect(sanitizePageSize(0, 0)).toBe(DEFAULT_TABLE_PAGE_SIZE);
    expect(sanitizePageSize(-5, NaN)).toBe(DEFAULT_TABLE_PAGE_SIZE);
  });
});
