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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addBackstageAuthHeaders } from './addBackstageAuthHeaders';

const BACKSTAGE_TOKEN_STORAGE_KEY = 'backstage_token';
const TOKEN = 'test-backstage-token';

describe('addBackstageAuthHeaders', () => {
  beforeEach(() => {
    localStorage.setItem(BACKSTAGE_TOKEN_STORAGE_KEY, TOKEN);
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('adds the token to a plain Record<string, string> without mutating the input', () => {
    const input: Record<string, string> = { 'X-Existing': 'keep-me' };
    const result = addBackstageAuthHeaders(input) as Record<string, string>;

    expect(result).toEqual({
      'X-Existing': 'keep-me',
      'X-BACKSTAGE-TOKEN': TOKEN,
    });
    expect(result).not.toBe(input);
    expect(input).toEqual({ 'X-Existing': 'keep-me' });
  });

  it('adds the token to a Headers instance without mutating the input', () => {
    const input = new Headers({ 'X-Existing': 'keep-me' });
    const result = addBackstageAuthHeaders(input);

    expect(result).toBeInstanceOf(Headers);
    expect((result as Headers).get('X-Existing')).toBe('keep-me');
    expect((result as Headers).get('X-BACKSTAGE-TOKEN')).toBe(TOKEN);
    expect(result).not.toBe(input);
    expect(input.get('X-BACKSTAGE-TOKEN')).toBeNull();
  });

  it('appends the token as a tuple when headers is a [name, value][] array', () => {
    const input: [string, string][] = [
      ['X-Existing', 'keep-me'],
      ['X-Other', 'also-keep'],
    ];
    const result = addBackstageAuthHeaders(input);

    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual([
      ['X-Existing', 'keep-me'],
      ['X-Other', 'also-keep'],
      ['X-BACKSTAGE-TOKEN', TOKEN],
    ]);
    // The tuple shape must survive — a Headers constructor accepts the result.
    expect(new Headers(result).get('X-BACKSTAGE-TOKEN')).toBe(TOKEN);
    expect(result).not.toBe(input);
  });
});
