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

import { addBackstageAuthHeaders } from './addBackstageAuthHeaders';
import { getBackstageToken } from './backstageMessageReceiver';

vi.mock('./backstageMessageReceiver', () => ({
  getBackstageToken: vi.fn(),
}));

describe('addBackstageAuthHeaders', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns headers unchanged when no token is present', () => {
    vi.mocked(getBackstageToken).mockReturnValue(null);
    const input: [string, string][] = [['Content-Type', 'application/json']];

    expect(addBackstageAuthHeaders(input)).toBe(input);
  });

  it('returns a plain object with token when headers are omitted', () => {
    vi.mocked(getBackstageToken).mockReturnValue('secret-token');

    expect(addBackstageAuthHeaders()).toEqual({
      'X-BACKSTAGE-TOKEN': 'secret-token',
    });
  });

  it('adds token to a Headers instance without mutating the original', () => {
    vi.mocked(getBackstageToken).mockReturnValue('secret-token');
    const original = new Headers({ 'Content-Type': 'application/json' });

    const result = addBackstageAuthHeaders(original);

    expect(result).toBeInstanceOf(Headers);
    expect((result as Headers).get('X-BACKSTAGE-TOKEN')).toBe('secret-token');
    expect((result as Headers).get('Content-Type')).toBe('application/json');
    expect(original.has('X-BACKSTAGE-TOKEN')).toBe(false);
  });

  it('adds token to a plain object without mutating the original', () => {
    vi.mocked(getBackstageToken).mockReturnValue('secret-token');
    const original = { 'Content-Type': 'application/json' };

    const result = addBackstageAuthHeaders(original);

    expect(result).toEqual({
      'Content-Type': 'application/json',
      'X-BACKSTAGE-TOKEN': 'secret-token',
    });
    expect(original).toEqual({ 'Content-Type': 'application/json' });
  });

  it('preserves tuple-array HeadersInit, replaces prior token case-insensitively, and does not mutate input', () => {
    vi.mocked(getBackstageToken).mockReturnValue('new-token');
    const original: [string, string][] = [
      ['Content-Type', 'application/json'],
      ['x-backstage-token', 'old-token'],
      ['X-Backstage-Token', 'mixed-case-token'],
    ];

    const result = addBackstageAuthHeaders(original);

    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual([
      ['Content-Type', 'application/json'],
      ['X-BACKSTAGE-TOKEN', 'new-token'],
    ]);
    expect(original).toEqual([
      ['Content-Type', 'application/json'],
      ['x-backstage-token', 'old-token'],
      ['X-Backstage-Token', 'mixed-case-token'],
    ]);
    const parsed = new Headers(result);
    expect(parsed.get('Content-Type')).toBe('application/json');
    expect(parsed.get('X-BACKSTAGE-TOKEN')).toBe('new-token');
  });

  it('handles an empty tuple-array HeadersInit', () => {
    vi.mocked(getBackstageToken).mockReturnValue('secret-token');
    const original: [string, string][] = [];

    const result = addBackstageAuthHeaders(original);

    expect(result).toEqual([['X-BACKSTAGE-TOKEN', 'secret-token']]);
    expect(original).toEqual([]);
  });
});
